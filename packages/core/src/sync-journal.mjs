// Internal to the Sync and first-generation admission services. Receipts must be retained outside the
// checkout. This coordinates cooperating writers, not hostile filesystem races.
import { Buffer } from "node:buffer";
import { createHmac, randomUUID } from "node:crypto";
import { constants as fs } from "node:fs";
import {
  link,
  mkdir,
  open,
  opendir,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";
import { isProjectPath, sha256Digest } from "./config-io.mjs";
import {
  active,
  appendLock,
  check,
  context,
  create,
  digest,
  guard,
  hash,
  host,
  inactive,
  inspect,
  location,
  lock,
  maxFile,
  maxJournal,
  maxTotal,
  mode,
  read,
  redact,
  same,
  session,
  stageImage,
  storage,
  store,
  syncDir,
  TransactionError,
  uuid,
} from "./config-transaction.mjs";

const sync = "sync";
const first = "first-generation";
const versionOf = (kind) => (kind === sync ? 2 : 1);
const baseline = "frontspan/frontspan.lock.json";
const maxEntries = 1024;
const maxTail = 512 * 1024;
const issued = new WeakMap();
const work = ({ id, kind }) => `${store}/${id}.${kind}`;
const identity = (s) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
const stamp = (s) => `${identity(s)}:${s.mtimeNs}`;
const isIdentity = (s) => typeof s === "string" && /^\d+:\d+:-?\d+$/u.test(s);
const isStamp = (s) =>
  typeof s === "string" && /^\d+:\d+:-?\d+:-?\d+$/u.test(s);
const fold = (s) =>
  s.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
const changed = (e) => !e.before || !e.after || !e.before.equals(e.after);
const privateFile = (j, i, slot) => `${work(j)}/${i}.${slot}`;

/** @typedef {Readonly<{file: string, beforeDigest: string | null, after: string | null}>} Entry */
/** @typedef {Readonly<{kind: "sync", version: 2, id: string, digest: string, proof: string}>} Receipt */
/** @typedef {Readonly<{kind: "first-generation", version: 1, id: string, digest: string, proof: string}>} FirstReceipt */
/** @typedef {Receipt | FirstReceipt} JournalReceipt */
/** @typedef {{projectBinding: string, planDigest: string, parents: Readonly<Record<string, string>>}} FirstPlan */
/** @typedef {"rollback" | "discard" | "cleanup"} Action */

function validatePaths(files) {
  check(
    files.length && files.length <= maxEntries && files.at(-1) === baseline,
  );
  const keys = new Set();
  for (const [i, path] of files.entries()) {
    check(typeof path === "string" && isProjectPath(path));
    const key = fold(path);
    check(
      !keys.has(key) &&
        (i === files.length - 1 ||
          (path.endsWith(".ts") &&
            !key.split("/").some((part) => part.startsWith(".")))),
    );
    keys.add(key);
  }
  for (const key of keys)
    for (let i = key.indexOf("/"); i !== -1; i = key.indexOf("/", i + 1))
      check(!keys.has(key.slice(0, i)));
}
function validateFirstPaths(files) {
  const paths = files.slice(0, -1);
  check(paths.length === 3);
  const types = paths.find((file) => file.endsWith("/types.ts"));
  check(types);
  const domain = dirname(types);
  const generatedRoot = dirname(domain);
  check(
    generatedRoot !== "." &&
      !fold(generatedRoot).split("/").includes("node_modules") &&
      paths.includes(`${generatedRoot}/index.ts`) &&
      paths.includes(`${domain}/index.ts`) &&
      paths.every((path, i) => i === 0 || paths[i - 1] < path),
  );
  return generatedRoot;
}
function capture(entries, firstPlan) {
  check(Array.isArray(entries) && entries.length <= maxEntries);
  let total = 0;
  const captured = Array.from(entries, (e) => {
    check(
      e &&
        Object.getPrototypeOf(e) === Object.prototype &&
        Reflect.ownKeys(e).length === 3,
    );
    for (const k of ["file", "beforeDigest", "after"])
      check(
        Object.getOwnPropertyDescriptor(e, k) &&
          "value" in Object.getOwnPropertyDescriptor(e, k),
      );
    const { file, beforeDigest, after } = e;
    check(beforeDigest === null ? after !== null : digest(beforeDigest));
    check(
      after === null ||
        (typeof after === "string" &&
          after.length <= maxFile &&
          after.isWellFormed()),
    );
    const n = after === null ? 0 : Buffer.byteLength(after);
    total += n;
    check(n <= maxFile && total <= maxTotal);
    return {
      file,
      beforeDigest,
      after: after === null ? null : Buffer.from(after),
    };
  });
  validatePaths(captured.map((e) => e.file));
  if (firstPlan) {
    validateFirstPaths(captured.map((e) => e.file));
    check(
      captured.length > 1 &&
        captured.every((e) => e.beforeDigest === null && e.after),
    );
  } else {
    check(captured.at(-1).beforeDigest && captured.at(-1).after);
  }
  return { captured, total };
}
// st_dev alone does not distinguish Linux bind mounts. Compare the already
// checked directory descriptors with the project root before mutation.
async function mountId(c, path, observed) {
  if (process.platform !== "linux") return null;
  const directory = await open(
    location(c, path),
    fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW,
  );
  try {
    check(
      same(observed, await directory.stat({ bigint: true })),
      "TX_CONFLICT",
    );
    const info = await open(
      `/proc/self/fdinfo/${directory.fd}`,
      fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK,
    );
    try {
      const data = Buffer.alloc(4096);
      const { bytesRead } = await info.read(data, 0, data.length, 0);
      const id = /^mnt_id:\s*(\d+)[ \t]*$/mu.exec(
        data.toString("utf8", 0, bytesRead),
      )?.[1];
      check(id && bytesRead < data.length, "TX_CONFLICT");
      return id;
    } finally {
      await info.close();
    }
  } finally {
    await directory.close();
  }
}
async function requireRootMount(c, path, observed) {
  if (process.platform === "linux") {
    c.mount ??= await mountId(c, ".", c.stat);
    check((await mountId(c, path, observed)) === c.mount, "TX_CONFLICT");
  }
}
async function parent(c, file) {
  const s = await inspect(c, dirname(file));
  check(s?.isDirectory(), "TX_CONFLICT");
  await requireRootMount(c, dirname(file), s);
  return identity(s);
}
async function optionalImage(c, file) {
  return (await inspect(c, file)) ? read(c, file, maxFile) : undefined;
}
function matches(observed, e, bytes, expectedStamp) {
  if (bytes === null) return observed === undefined;
  return (
    observed &&
    stamp(observed.s) === expectedStamp &&
    mode(observed.s) === e.mode &&
    Number(observed.s.gid) === e.gid &&
    observed.bytes.equals(bytes)
  );
}
// On case-sensitive filesystems a differently spelled portable alias is still
// a collision. Bound each directory walk and check the directory identity.
async function checkSpelling(c, file) {
  let directory = ".";
  for (const name of file.split("/")) {
    const before = await inspect(c, directory);
    check(before?.isDirectory(), "TX_CONFLICT");
    let count = 0;
    for await (const entry of await opendir(location(c, directory))) {
      check(++count <= 1024, "TX_CONFLICT");
      check(
        fold(entry.name) !== fold(name) || entry.name === name,
        "TX_CONFLICT",
      );
    }
    const after = await inspect(c, directory);
    check(
      after && same(before, after) && before.ctimeNs === after.ctimeNs,
      "TX_CONFLICT",
    );
    directory = directory === "." ? name : `${directory}/${name}`;
  }
}
async function target(c, e) {
  await checkSpelling(c, e.file);
  check((await parent(c, e.file)) === e.parent, "TX_CONFLICT");
  return optionalImage(c, e.file);
}
function encode(j) {
  return Buffer.from(
    JSON.stringify({
      ...j,
      entries: j.entries.map((e) => [
        e.file,
        e.parent,
        e.old,
        e.mode,
        e.gid,
        e.before?.toString("base64") ?? null,
        e.after?.toString("base64") ?? null,
      ]),
    }),
  );
}
function decode(raw, kind) {
  const j = JSON.parse(raw.toString("utf8"));
  check(Array.isArray(j?.entries) && j.entries.length <= maxEntries);
  let total = 0;
  function image(s) {
    if (s === null) return null;
    check(typeof s === "string" && s.length <= 4 * Math.ceil(maxFile / 3));
    const bytes = Buffer.from(s, "base64");
    total += bytes.length;
    check(
      bytes.length <= maxFile &&
        total <= maxTotal &&
        bytes.toString("base64") === s,
    );
    return bytes;
  }
  j.entries = j.entries.map((row) => {
    check(Array.isArray(row) && row.length === 7);
    const [file, parent, old, mode, gid, b, a] = row;
    check(
      isIdentity(parent) &&
        (b === null ? old === null && a !== null : isStamp(old)),
    );
    check(
      Number.isInteger(mode) &&
        mode >= 0 &&
        mode <= 0o777 &&
        !(mode & 0o111) &&
        (mode & 0o600) === 0o600,
    );
    check(Number.isSafeInteger(gid) && gid >= 0);
    return { file, parent, old, mode, gid, before: image(b), after: image(a) };
  });
  validatePaths(j.entries.map((e) => e.file));
  if (kind === first) {
    validateFirstPaths(j.entries.map((e) => e.file));
    check(
      digest(j.planDigest) &&
        j.entries.length > 1 &&
        j.entries.every((e) => e.before === null && e.after),
    );
  } else {
    check(j.entries.at(-1).before && j.entries.at(-1).after);
  }
  return j;
}
function credential(r, kind) {
  const version = versionOf(kind);
  const id = r?.id,
    proof = r?.proof,
    d = r?.digest;
  check(
    r?.kind === kind &&
      r.version === version &&
      uuid(id) &&
      uuid(proof) &&
      digest(d),
  );
  return { kind, version, id, proof, digest: d };
}
function auth(r, label, text) {
  return createHmac("sha256", r.proof)
    .update(`${r.kind}:${r.version}:${r.digest}:${label}:`)
    .update(text)
    .digest("hex");
}
function seal(r, label, value) {
  const text = JSON.stringify(value);
  return Buffer.from(`\n${auth(r, label, text)} ${text}`);
}
function unseal(r, label, line) {
  const text = line.slice(65);
  check(
    line[64] === " " && line.slice(0, 64) === auth(r, label, text),
    "TX_MANUAL",
  );
  return JSON.parse(text);
}
function commitment(kind, proof, root, planDigest) {
  return kind === sync
    ? hash(proof)
    : hash(JSON.stringify([kind, 1, root, planDigest, proof]));
}
async function journal(c, r) {
  check(await inspect(c, lock), "TX_MANUAL");
  await requireRootMount(c, store, await inspect(c, store));
  const { s, bytes } = await read(c, lock, maxJournal + maxTail);
  const nl = bytes.indexOf(10);
  const raw = nl < 0 ? bytes : bytes.subarray(0, nl);
  check(
    mode(s) === 0o600 &&
      raw.length <= maxJournal &&
      sha256Digest(raw) === r.digest,
  );
  const j = decode(raw, r.kind);
  check(
    j.version === r.version &&
      j.kind === r.kind &&
      j.id === r.id &&
      j.root === c.binding &&
      j.host === host &&
      j.receiptCommitment ===
        commitment(r.kind, r.proof, c.binding, j.planDigest) &&
      uuid(j.session) &&
      Number.isSafeInteger(j.pid) &&
      j.pid > 0,
  );
  let ready, decision;
  if (nl !== -1) {
    check(bytes.length - nl <= maxTail, "TX_MANUAL");
    const lines = bytes
      .subarray(nl + 1)
      .toString("utf8")
      .split("\n");
    check(lines.length <= 2, "TX_MANUAL");
    ready = unseal(r, "ready", lines[0]);
    check(
      ready &&
        Array.isArray(ready.images) &&
        ready.images.length === j.entries.length,
      "TX_MANUAL",
    );
    check(
      j.entries.some(changed)
        ? isIdentity(ready.workspace)
        : ready.workspace === null,
      "TX_MANUAL",
    );
    for (const [i, e] of j.entries.entries()) {
      const pair = ready.images[i];
      check(
        Array.isArray(pair) &&
          pair.length === 2 &&
          (changed(e) && e.after ? isStamp(pair[0]) : pair[0] === null) &&
          (changed(e) && e.before && e.after
            ? isStamp(pair[1])
            : pair[1] === null),
        "TX_MANUAL",
      );
    }
    if (lines.length === 2) {
      decision = unseal(r, "decision", lines[1]);
      check(
        Array.isArray(decision) &&
          decision.length === 2 &&
          ((decision[0] === "commit" && decision[1] === 0) ||
            (decision[0] === "rollback" &&
              Number.isInteger(decision[1]) &&
              decision[1] > 0 &&
              decision[1] <= j.entries.filter(changed).length)),
        "TX_MANUAL",
      );
    }
  }
  return { j, s, bytes, ready, decision };
}
async function unchangedLock(c, r, previous) {
  const current = await journal(c, r);
  check(
    same(previous.s, current.s) &&
      current.s.ctimeNs === previous.s.ctimeNs &&
      current.bytes.equals(previous.bytes),
    "TX_MANUAL",
  );
  return current;
}
async function recordPhase(c, r, previous, label, value) {
  const data = seal(r, label, value);
  check(
    previous.bytes.length + data.length <= maxJournal + maxTail,
    "TX_MANUAL",
  );
  await unchangedLock(c, r, previous);
  await appendLock(c, previous.s, data);
  const current = await journal(c, r);
  check(
    same(previous.s, current.s) &&
      current.bytes.equals(Buffer.concat([previous.bytes, data])),
    "TX_MANUAL",
  );
  return current;
}
const decisionStage = (id) => `${store}/${id}.decision-stage`;

// Publish a complete, already-fsynced decision atomically at the *same* lock
// path. An interrupted pre-publication stage is manual, never a commit vote.
async function publishDecision(c, r, previous, value) {
  const path = decisionStage(r.id);
  const bytes = Buffer.concat([previous.bytes, seal(r, "decision", value)]);
  check(bytes.length <= maxJournal + maxTail, "TX_MANUAL");
  await create(c, path, bytes, 0o600);
  const staged = await read(c, path, maxJournal + maxTail);
  check(mode(staged.s) === 0o600 && staged.bytes.equals(bytes), "TX_MANUAL");
  await unchangedLock(c, r, previous);
  await rename(location(c, path), location(c, lock));
}

async function release(c, r, previous) {
  await unchangedLock(c, r, previous);
  await unlink(location(c, lock));
  await syncDir(c, store);
}

/**
 * Read-only. Only an admitted, ordered manifest union may reach this engine.
 * @param {string} root
 * @param {readonly Entry[]} entries
 * @param {() => boolean | Promise<boolean>} revalidate
 * @param {() => boolean | Promise<boolean>} [verifyResult]
 * @param {() => boolean | Promise<boolean>} [beforeBaseline]
 * @param {FirstPlan} [firstPlan]
 * @returns {Promise<JournalReceipt>}
 */
function prepareTransaction(
  root,
  entries,
  revalidate,
  verifyResult,
  beforeBaseline,
  firstPlan,
) {
  return redact(async () => {
    check(
      typeof revalidate === "function" &&
        (verifyResult === undefined || typeof verifyResult === "function") &&
        (beforeBaseline === undefined || typeof beforeBaseline === "function"),
    );
    const input = capture(entries, firstPlan);
    const c = await context(root);
    const kind = firstPlan ? first : sync;
    const version = versionOf(kind);
    if (firstPlan) {
      check(
        digest(firstPlan.planDigest) && c.binding === firstPlan.projectBinding,
        "TX_CONFLICT",
      );
      await idleWriter(c);
      const files = input.captured.map((e) => e.file);
      await observeTargets(c, validateFirstPaths(files), files, 0);
    }
    const images = [];
    for (const e of input.captured) {
      await checkSpelling(c, e.file);
      const p = await parent(c, e.file);
      if (firstPlan)
        check(firstPlan.parents[e.file] === hash(p), "TX_CONFLICT");
      const old = await optionalImage(c, e.file);
      check(
        e.beforeDigest === null
          ? !old
          : old && sha256Digest(old.bytes) === e.beforeDigest,
        "TX_CONFLICT",
      );
      input.total += old?.bytes.length ?? 0;
      check(input.total <= maxTotal);
      images.push({
        file: e.file,
        parent: p,
        old: old ? stamp(old.s) : null,
        mode: old ? mode(old.s) : 0o600,
        gid: old ? Number(old.s.gid) : process.getegid(),
        before: old?.bytes ?? null,
        after: e.after,
      });
    }
    const id = randomUUID(),
      proof = randomUUID();
    const j = {
      version,
      kind,
      id,
      receiptCommitment: commitment(
        kind,
        proof,
        c.binding,
        firstPlan?.planDigest,
      ),
      ...(firstPlan ? { planDigest: firstPlan.planDigest } : {}),
      root: c.binding,
      host,
      pid: process.pid,
      session,
      entries: images,
    };
    const bytes = encode(j);
    check(bytes.length <= maxJournal);
    const receipt = Object.freeze({
      kind,
      version,
      id,
      digest: sha256Digest(bytes),
      proof,
    });
    issued.set(receipt, {
      root: c.binding,
      bytes,
      revalidate,
      verifyResult,
      beforeBaseline,
    });
    return /** @type {JournalReceipt} */ (receipt);
  });
}

async function validateCallback(fn) {
  let result;
  try {
    result = await fn();
  } catch {
    throw new TransactionError("TX_REVALIDATE");
  }
  check(result === true, "TX_REVALIDATE");
}
async function workspace(c, journal, expected, optional) {
  const s = await inspect(c, work(journal));
  if (expected === null || !s) {
    check(!s && (expected === null || optional), "TX_MANUAL");
    return undefined;
  }
  check(
    s.isDirectory() &&
      mode(s) === 0o700 &&
      s.uid === BigInt(process.geteuid()) &&
      (expected === undefined || identity(s) === expected),
    "TX_MANUAL",
  );
  return s;
}
async function stage(c, j) {
  const images = [];
  let owner = null;
  if (j.entries.some(changed)) {
    await mkdir(location(c, work(j)), { mode: 0o700 });
    owner = identity(await workspace(c, j, undefined, false));
    await syncDir(c, store);
  }
  for (const [i, e] of j.entries.entries()) {
    const pair = [null, null];
    if (changed(e) && e.after) {
      pair[0] = stamp(
        await stageImage(c, privateFile(j, i, "next"), e.after, e.mode, e.gid),
      );
      if (e.before)
        pair[1] = stamp(
          await stageImage(
            c,
            privateFile(j, i, "undo"),
            e.before,
            e.mode,
            e.gid,
          ),
        );
    }
    images.push(pair);
  }
  return { workspace: owner, images };
}

// There are no per-file progress claims. A verified prefix is reconstructed
// from the pre-staged inode identities and the original inodes in tombstones.
// A two-link create cut is deliberately manual, not inferred from equal bytes.
async function scan(c, record, rollingBack = 0) {
  const { j, ready, decision } = record;
  const dir = await workspace(
    c,
    j,
    ready ? ready.workspace : null,
    Boolean(decision),
  );
  const cleanup = new Map();
  const evidence = [];
  let prefix = 0,
    ordinal = 0,
    foundBefore = false;
  async function slot(i, name, e, bytes, expectedStamp) {
    const path = privateFile(j, i, name);
    const observed = dir && (await optionalImage(c, path));
    if (observed || (!decision && bytes !== null)) {
      check(matches(observed, e, bytes, expectedStamp), "TX_MANUAL");
      if (observed) {
        cleanup.set(`${i}.${name}`, { path, e, bytes, expectedStamp });
        evidence.push(String(observed.s.ctimeNs));
      }
    }
  }
  for (const [i, e] of j.entries.entries()) {
    const observed = await target(c, e);
    const [next, undo] = ready?.images[i] ?? [null, null];
    evidence.push(observed ? String(observed.s.ctimeNs) : null);
    const old = matches(observed, e, e.before, e.old);
    if (!changed(e) || !ready) {
      check(old, "TX_CONFLICT");
      continue;
    }
    ordinal++;
    let after;
    let reverted = false;
    if (decision?.[0] === "commit") {
      after = true;
    } else if (decision?.[0] === "rollback" || rollingBack) {
      reverted = ordinal <= (decision?.[1] ?? rollingBack);
      after = false;
    } else {
      after = !old;
      check(!after || !foundBefore, "TX_CONFLICT");
      if (!after) foundBefore = true;
    }
    if (after) prefix++;
    check(
      after
        ? matches(observed, e, e.after, next)
        : matches(observed, e, e.before, reverted && undo ? undo : e.old),
      "TX_CONFLICT",
    );
    await slot(i, "next", e, !after && !reverted ? e.after : null, next);
    await slot(i, "undo", e, undo && !reverted ? e.before : null, undo);
    await slot(i, "deleted", e, after && !e.after ? e.before : null, e.old);
  }
  if (dir) {
    const listing = await opendir(location(c, work(j)));
    let count = 0;
    for await (const entry of listing)
      check(++count <= cleanup.size && cleanup.has(entry.name), "TX_MANUAL");
    check(count === cleanup.size, "TX_MANUAL");
    const end = await workspace(c, j, ready.workspace, false);
    check(dir.ctimeNs === end.ctimeNs, "TX_MANUAL");
  }
  return { prefix, cleanup, evidence };
}
async function checkedPrivate(c, path, e, bytes, id) {
  const file = await read(c, path, maxFile);
  check(matches(file, e, bytes, id), "TX_MANUAL");
  return file.s;
}
async function moveExclusive(c, from, to, original) {
  try {
    await link(location(c, from), location(c, to));
  } catch (error) {
    if (error.code === "EEXIST") throw new TransactionError("TX_CONFLICT");
    throw error;
  }
  await syncDir(c, dirname(to));
  const source = await inspect(c, from),
    dest = await inspect(c, to);
  check(
    source?.nlink === 2n &&
      dest?.nlink === 2n &&
      same(source, original) &&
      same(dest, original),
    "TX_MANUAL",
  );
  await unlink(location(c, from));
}
async function mutate(c, record, i, undoing) {
  const { j, ready } = record;
  const e = j.entries[i];
  const [next, undo] = ready.images[i];
  if (!changed(e)) {
    check(matches(await target(c, e), e, e.before, e.old), "TX_CONFLICT");
    return;
  }
  await workspace(c, j, ready.workspace, false);
  const slot = e.before && !e.after ? "deleted" : undoing ? "undo" : "next";
  const imagePath = privateFile(j, i, slot);
  const remove = undoing ? !e.before : !e.after;
  const exclusive = undoing ? !e.after : !e.before;
  let source;
  if (!remove)
    source = await checkedPrivate(
      c,
      imagePath,
      e,
      undoing ? e.before : e.after,
      undoing ? (undo ?? e.old) : next,
    );
  if (remove && !undoing) check(!(await inspect(c, imagePath)), "TX_MANUAL");
  if (!undoing && e.before && e.after) {
    await checkedPrivate(c, privateFile(j, i, "undo"), e, e.before, undo);
  }
  check(
    matches(
      await target(c, e),
      e,
      undoing ? e.after : e.before,
      undoing ? next : e.old,
    ),
    "TX_CONFLICT",
  );
  if (remove) {
    if (undoing) await unlink(location(c, e.file));
    else await rename(location(c, e.file), location(c, imagePath));
  } else if (exclusive) {
    await moveExclusive(c, imagePath, e.file, source);
  } else {
    await rename(location(c, imagePath), location(c, e.file));
  }
  await syncDir(c, dirname(e.file));
  await syncDir(c, work(j));
  check(
    matches(
      await target(c, e),
      e,
      undoing ? e.before : e.after,
      undoing ? (undo ?? e.old) : next,
    ),
    "TX_CONFLICT",
  );
  if (remove && !undoing)
    await checkedPrivate(c, imagePath, e, e.before, e.old);
}

async function cleanupWorkspace(c, r, record) {
  const { cleanup } = await scan(c, record);
  if (
    record.ready?.workspace &&
    (await workspace(c, r, record.ready.workspace, true))
  ) {
    for (const { path, e, bytes, expectedStamp } of cleanup.values()) {
      await workspace(c, r, record.ready.workspace, false);
      await checkedPrivate(c, path, e, bytes, expectedStamp);
      await unlink(location(c, path));
    }
    await syncDir(c, work(r));
    await workspace(c, r, record.ready.workspace, false);
    await rmdir(location(c, work(r)));
    await syncDir(c, store);
  }
}

async function cleanupAndRelease(c, r, record) {
  await cleanupWorkspace(c, r, record);
  await release(c, r, record);
}

/**
 * @param {string} root
 * @param {JournalReceipt} receipt
 * @param {"sync" | "first-generation"} kind
 * @param {() => void} [onSafeAbort]
 * @returns {Promise<{status: "applied" | "committed-cleanup-required"}>}
 */
function applyTransaction(root, receipt, kind, onSafeAbort) {
  return redact(async () => {
    const r = credential(receipt, kind);
    const plan = issued.get(receipt);
    check(plan);
    issued.delete(receipt);
    const c = await context(root);
    check(plan.root === c.binding);
    active.add(r.id);
    try {
      if (kind === first) {
        try {
          await c.requireUnreserved();
          await idleWriter(c);
        } catch (error) {
          // The read-only guard refused before storage or lock creation was
          // attempted. The phase, not the diagnostic, proves no write by us.
          onSafeAbort?.();
          throw error;
        }
      } else await c.requireUnreserved();
      const existingStore = await inspect(c, store);
      if (existingStore) await requireRootMount(c, store, existingStore);
      const cache = await inspect(c, ".cache");
      if (cache) await requireRootMount(c, ".cache", cache);
      await storage(c);
      await requireRootMount(c, store, await inspect(c, store));
      const created = await create(c, lock, plan.bytes, 0o600);
      let record = await journal(c, r);
      if (kind === first) {
        // Authenticate the pristine record and bind it to the descriptor from
        // our exclusive create before using it as a cleanup credential.
        check(
          same(created, record.s) && record.bytes.equals(plan.bytes),
          "TX_MANUAL",
        );
      } else {
        check(!record.ready && !(await inspect(c, guard(r.id))), "TX_MANUAL");
        await workspace(c, r, null, false);
      }
      const files = kind === first ? record.j.entries.map((e) => e.file) : null;
      const generatedRoot = files && validateFirstPaths(files);
      try {
        await c.requireUnreserved();
        if (files) {
          await observeTargets(c, generatedRoot, files, 0);
          await checkLockedFirstWriter(c, r, record);
        }
        await validateCallback(plan.revalidate);
        if (files) await observeTargets(c, generatedRoot, files, 0);
        await scan(c, record);
        if (files) await checkLockedFirstWriter(c, r, record);
      } catch (error) {
        // No mutation or staging has started. For first generation, leave
        // every foreign marker alone and release only our unchanged lock.
        if (!files) {
          await workspace(c, r, null, false);
          check(!(await inspect(c, guard(r.id))), "TX_MANUAL");
        }
        await release(c, r, record);
        // Do not signal this for acquire failures, failed release/fsync, or
        // any failure after staging began, even when the lock is absent.
        if (kind === first) onSafeAbort?.();
        throw error;
      }
      record = await recordPhase(
        c,
        r,
        record,
        "ready",
        await stage(c, record.j),
      );
      check((await scan(c, record)).prefix === 0, "TX_CONFLICT");
      const last = record.j.entries.length - 1;
      for (let i = 0; i < last; i++) await mutate(c, record, i, false);
      if (plan.beforeBaseline) await validateCallback(plan.beforeBaseline);
      check(
        (await scan(c, record)).prefix ===
          record.j.entries.slice(0, last).filter(changed).length,
        "TX_CONFLICT",
      );
      if (files) await observeTargets(c, generatedRoot, files, last);
      await mutate(c, record, last, false);
      if (plan.verifyResult) await validateCallback(plan.verifyResult);
      if (files) await observeTargets(c, generatedRoot, files, files.length);
      const { prefix } = await scan(c, record);
      check(prefix === record.j.entries.filter(changed).length, "TX_CONFLICT");
      // Publication of the verified terminal decision is irreversible from
      // this process's perspective. Do not report a post-publication cleanup
      // or directory durability failure as an ordinary failed apply.
      await publishDecision(c, r, record, ["commit", 0]);
      try {
        await syncDir(c, store);
        record = await journal(c, r);
        await cleanupAndRelease(c, r, record);
      } catch {
        return { status: "committed-cleanup-required" };
      }
      return { status: "applied" };
    } finally {
      active.delete(r.id);
    }
  });
}

async function recovery(c, r) {
  const record = await journal(c, r);
  inactive(record.j);
  check(!(await inspect(c, decisionStage(r.id))), "TX_MANUAL");
  const { prefix, cleanup, evidence } = await scan(c, record);
  /** @type {Action} */
  const action = record.decision ? "cleanup" : prefix ? "rollback" : "discard";
  const stateDigest = hash(
    JSON.stringify([
      sha256Digest(record.bytes),
      identity(record.s),
      String(record.s.ctimeNs),
      action,
      prefix,
      [...cleanup.keys()],
      evidence,
    ]),
  );
  return { record, prefix, action, stateDigest };
}

/** @param {string} root @param {JournalReceipt} receipt @param {"sync" | "first-generation"} kind @returns {Promise<{action: Action, stateDigest: string}>} */
function previewRecovery(root, receipt, kind) {
  return redact(async () => {
    const r = credential(receipt, kind),
      c = await context(root);
    await c.requireNoGuards();
    check(!(await inspect(c, guard(r.id))), "TX_BUSY");
    const { action, stateDigest } = await recovery(c, r);
    check(!(await inspect(c, guard(r.id))), "TX_BUSY");
    await c.requireNoGuards();
    return { action, stateDigest };
  });
}

/** @param {string} root @param {JournalReceipt} receipt @param {string} expectedStateDigest @param {"sync" | "first-generation"} kind @returns {Promise<{action: Action}>} */
function recoverTransaction(root, receipt, expectedStateDigest, kind) {
  return redact(async () => {
    check(digest(expectedStateDigest));
    const r = credential(receipt, kind),
      c = await context(root),
      claim = guard(r.id);
    await c.requireUnreserved();
    check(!(await inspect(c, claim)), "TX_BUSY");
    check(
      (await recovery(c, r)).stateDigest === expectedStateDigest,
      "TX_CONFLICT",
    );
    try {
      await mkdir(location(c, claim), { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") throw new TransactionError("TX_BUSY");
      throw error;
    }
    const owner = await inspect(c, claim);
    check(
      owner?.isDirectory() &&
        mode(owner) === 0o700 &&
        owner.uid === BigInt(process.geteuid()),
      "TX_MANUAL",
    );
    let safeToReleaseClaim = true;
    try {
      await syncDir(c, store);
      let { record, prefix, action, stateDigest } = await recovery(c, r);
      check(stateDigest === expectedStateDigest, "TX_CONFLICT");
      if (action === "rollback") {
        // Interrupted recovery is manual. Keep its durable exclusive claim
        // until rollback, verification and cleanup have all completed.
        safeToReleaseClaim = false;
        const cut = record.j.entries
          .map((e, i) => (changed(e) ? i : -1))
          .filter((i) => i !== -1)
          .slice(0, prefix);
        for (const i of cut.reverse()) await mutate(c, record, i, true);
        await scan(c, record, prefix);
        await publishDecision(c, r, record, ["rollback", prefix]);
        await syncDir(c, store);
        record = await journal(c, r);
      } else if (action === "discard" && record.ready) {
        // No mutations landed; a terminal marker permits interrupted cleanup
        // without mistaking a missing stage for complete staging evidence.
        safeToReleaseClaim = false;
      }
      if (action === "discard" && record.ready) {
        // Clean only checked stages. A cut here retains the claim and requires
        // manual inspection; without an applied prefix nothing needs undoing.
        await cleanupAndRelease(c, r, record);
      } else {
        await cleanupAndRelease(c, r, record);
      }
      safeToReleaseClaim = true;
      return { action };
    } finally {
      if (safeToReleaseClaim) {
        const current = await inspect(c, claim);
        check(current?.isDirectory() && same(current, owner), "TX_MANUAL");
        await rmdir(location(c, claim));
        await syncDir(c, store);
      }
    }
  });
}

/**
 * @param {string} root
 * @param {readonly Entry[]} entries
 * @param {() => boolean | Promise<boolean>} revalidate
 * @param {() => boolean | Promise<boolean>} [verifyResult]
 * @param {() => boolean | Promise<boolean>} [beforeBaseline]
 */
export const prepareSyncTransaction = (
  root,
  entries,
  revalidate,
  verifyResult,
  beforeBaseline,
) =>
  /** @type {Promise<Receipt>} */ (
    prepareTransaction(root, entries, revalidate, verifyResult, beforeBaseline)
  );
/** @param {string} root @param {Receipt} receipt */
export const applySyncTransaction = (root, receipt) =>
  applyTransaction(root, receipt, sync);
/** @param {string} root @param {Receipt} receipt */
export const previewSyncTransactionRecovery = (root, receipt) =>
  previewRecovery(root, receipt, sync);
/** @param {string} root @param {Receipt} receipt @param {string} stateDigest */
export const recoverSyncTransaction = (root, receipt, stateDigest) =>
  recoverTransaction(root, receipt, stateDigest, sync);

/**
 * @param {string} root
 * @param {readonly Entry[]} entries
 * @param {() => boolean | Promise<boolean>} revalidate
 * @param {() => boolean | Promise<boolean>} verifyResult
 * @param {() => boolean | Promise<boolean>} beforeBaseline
 * @param {FirstPlan} plan
 */
export function prepareFirstGenerationTransaction(
  root,
  entries,
  revalidate,
  verifyResult,
  beforeBaseline,
  plan,
) {
  return redact(() => {
    check(
      plan &&
        typeof verifyResult === "function" &&
        typeof beforeBaseline === "function",
    );
    return /** @type {Promise<FirstReceipt>} */ (
      prepareTransaction(
        root,
        entries,
        revalidate,
        verifyResult,
        beforeBaseline,
        plan,
      )
    );
  });
}
/** @param {string} root @param {FirstReceipt} receipt @param {() => void} [onSafeAbort] */
export const applyFirstGenerationTransaction = (root, receipt, onSafeAbort) =>
  applyTransaction(root, receipt, first, onSafeAbort);
/** @param {string} root @param {FirstReceipt} receipt */
export const previewFirstGenerationTransactionRecovery = (root, receipt) =>
  previewRecovery(root, receipt, first);
/** @param {string} root @param {FirstReceipt} receipt @param {string} stateDigest */
export const recoverFirstGenerationTransaction = (root, receipt, stateDigest) =>
  recoverTransaction(root, receipt, stateDigest, first);

/**
 * @param {AsyncIterable<Pick<import("node:fs").Dirent, "name" | "isFile">>} entries
 * @param {"idle" | "locked" | "transition"} state
 */
export async function validateFirstGenerationStoreListing(entries, state) {
  let hasLock = false,
    hasIgnore = false,
    pendingManual = false;
  for await (const entry of entries) {
    // Legacy first-generation treats unknown regular files as manual evidence,
    // but a retained recovery directory excludes every writer.
    if (state === "transition" || !entry.isFile())
      check(!fold(entry.name).endsWith(".recover"), "TX_BUSY");
    if (entry.name === "project.lock") {
      check(state === "locked", "TX_BUSY");
      check(!hasLock && entry.isFile(), "TX_MANUAL");
      hasLock = true;
    } else if (entry.name === ".gitignore" && !hasIgnore && entry.isFile()) {
      hasIgnore = true;
    } else {
      // Only C1 must keep scanning: a later recovery guard takes precedence.
      check(state === "transition", "TX_MANUAL");
      pendingManual = true;
    }
  }
  check(!pendingManual, "TX_MANUAL");
  if (state === "locked") check(hasLock && hasIgnore, "TX_MANUAL");
  return hasIgnore;
}

async function observeFirstWriterStore(c, state) {
  await checkSpelling(c, ".cache");
  const cache = await inspect(c, ".cache");
  if (cache) {
    check(cache.isDirectory(), "TX_MANUAL");
    await requireRootMount(c, ".cache", cache);
    await checkSpelling(c, store);
  }
  const directory = await inspect(c, store);
  if (state === "locked") check(directory, "TX_MANUAL");
  if (directory) {
    await requireRootMount(c, store, directory);
    await checkSpelling(c, lock);
    if (state !== "locked") check(!(await inspect(c, lock)), "TX_BUSY");
    const listing = await opendir(location(c, store));
    if (await validateFirstGenerationStoreListing(listing, state)) {
      const { bytes } = await read(c, `${store}/.gitignore`, 2);
      check(bytes.equals(Buffer.from("*\n")), "TX_MANUAL");
    }
  }
  const end = await inspect(c, store);
  check(
    directory
      ? end && same(directory, end) && directory.ctimeNs === end.ctimeNs
      : !end,
    "TX_BUSY",
  );
  return end;
}

async function checkLockedFirstWriter(c, r, record) {
  await observeFirstWriterStore(c, "locked");
  await unchangedLock(c, r, record);
}

async function idleWriter(c, state = "idle") {
  const end = await observeFirstWriterStore(c, state);
  return hash(
    JSON.stringify([
      c.binding,
      end ? identity(end) : null,
      String(end?.ctimeNs),
    ]),
  );
}

/** @param {string} root */
export function observeFirstGenerationWriter(root) {
  return observeWriter(root, "idle");
}

/** @param {string} root */
export function observeTransitionWriter(root) {
  return observeWriter(root, "transition");
}

async function observeWriter(root, state) {
  return redact(async () => {
    const c = await context(root);
    return {
      root: c.root,
      projectBinding: c.binding,
      stateDigest: await idleWriter(c, state),
    };
  });
}

/** @param {string} root @param {string} binding @param {string} file */
export function captureFirstGenerationInput(root, binding, file) {
  return redact(async () => {
    check(
      isProjectPath(file) && !fold(file).split("/").includes("node_modules"),
    );
    const c = await context(root);
    check(c.binding === binding, "TX_CONFLICT");
    await checkSpelling(c, file);
    const p = await parent(c, file);
    const { bytes } = await read(c, file, maxFile);
    check((await parent(c, file)) === p, "TX_CONFLICT");
    return { bytes, size: bytes.length, digest: sha256Digest(bytes) };
  });
}

/**
 * Inspect the entire generated tree, not just the proposed destinations.
 * At later phases exactly the declared prefix may exist. The journal separately
 * checks the bytes and staged inode identity of every file in that prefix.
 * @param {string} root
 * @param {string} binding
 * @param {string} generatedRoot
 * @param {readonly string[]} files
 * @param {number} prefix
 * @returns {Promise<Record<string, string>>}
 */
export function observeFirstGenerationTargets(
  root,
  binding,
  generatedRoot,
  files,
  prefix,
) {
  return redact(async () => {
    validatePaths(files);
    check(
      generatedRoot === validateFirstPaths(files) &&
        Number.isInteger(prefix) &&
        prefix >= 0 &&
        prefix <= files.length,
    );
    const c = await context(root);
    check(c.binding === binding, "TX_CONFLICT");
    return observeTargets(c, generatedRoot, files, prefix);
  });
}

async function observeTargets(c, generatedRoot, files, prefix) {
  await checkGeneratedTree(
    c,
    generatedRoot,
    new Set(files.slice(0, Math.min(files.length - 1, prefix))),
  );
  const parents = Object.create(null);
  for (const [i, file] of files.entries()) {
    await checkSpelling(c, file);
    const observed = await inspect(c, file);
    check(i < prefix ? observed?.isFile() : !observed, "TX_CONFLICT");
    parents[file] = hash(await parent(c, file));
  }
  return parents;
}

async function checkGeneratedTree(c, generatedRoot, expected) {
  const directories = [generatedRoot];
  let count = 0;
  await checkSpelling(c, generatedRoot);
  for (const path of directories) {
    const before = await inspect(c, path);
    check(before?.isDirectory(), "TX_CONFLICT");
    await requireRootMount(c, path, before);
    const names = new Set();
    for await (const entry of await opendir(location(c, path))) {
      const file = `${path}/${entry.name}`,
        key = fold(entry.name);
      check(
        ++count <= maxEntries &&
          isProjectPath(file) &&
          !key.startsWith(".") &&
          key !== "node_modules" &&
          !names.has(key),
        "TX_CONFLICT",
      );
      names.add(key);
      if (entry.isDirectory()) directories.push(file);
      else check(entry.isFile() && expected.delete(file), "TX_CONFLICT");
    }
    const after = await inspect(c, path);
    check(
      after && same(before, after) && before.ctimeNs === after.ctimeNs,
      "TX_CONFLICT",
    );
  }
  check(expected.size === 0, "TX_CONFLICT");
}

/** Read-only; paths and before-images come from the private transition planner.
 * @param {string} root
 * @param {string} binding
 * @param {readonly {path: string, beforeDigest: string | null}[]} operations
 */
export function observeTransitionTargets(root, binding, operations) {
  return redact(async () => {
    validatePaths(operations.map(({ path }) => path));
    const c = await context(root);
    check(c.binding === binding, "TX_CONFLICT");
    const expected = new Set(
      operations
        .filter(({ beforeDigest }) => beforeDigest !== null)
        .map(({ path }) => path),
    );
    check(expected.delete(baseline));
    await checkGeneratedTree(c, "src/generated", expected);
    /** @type {Record<string, string>} */
    const parentBindings = Object.create(null);
    /** @type {Record<string, {identity: string, digest: string} | null>} */
    const targets = Object.create(null);
    for (const { path, beforeDigest } of operations) {
      const p = await parent(c, path);
      const image = await target(c, { file: path, parent: p });
      check((await parent(c, path)) === p, "TX_CONFLICT");
      parentBindings[path] = hash(p);
      const digest = image ? sha256Digest(image.bytes) : null;
      check(digest === beforeDigest, "TX_CONFLICT");
      targets[path] = image ? { identity: hash(stamp(image.s)), digest } : null;
    }
    return { parentBindings, targets };
  });
}
