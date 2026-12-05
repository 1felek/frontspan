// Internal to the sync admission service. Receipts must be retained outside the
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

const kind = "sync";
const version = 2;
const baseline = "frontspan/frontspan.lock.json";
const maxEntries = 1024;
const maxTail = 512 * 1024;
const issued = new WeakMap();
const work = (id) => `${store}/${id}.sync`;
const identity = (s) => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
const stamp = (s) => `${identity(s)}:${s.mtimeNs}`;
const isIdentity = (s) => typeof s === "string" && /^\d+:\d+:-?\d+$/u.test(s);
const isStamp = (s) =>
  typeof s === "string" && /^\d+:\d+:-?\d+:-?\d+$/u.test(s);
const fold = (s) =>
  s.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
const changed = (e) => !e.before || !e.after || !e.before.equals(e.after);
const privateFile = (id, i, slot) => `${work(id)}/${i}.${slot}`;

/** @typedef {Readonly<{file: string, beforeDigest: string | null, after: string | null}>} Entry */
/** @typedef {Readonly<{kind: "sync", version: 2, id: string, digest: string, proof: string}>} Receipt */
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
function capture(entries) {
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
  check(captured.at(-1).beforeDigest && captured.at(-1).after);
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
function decode(raw) {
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
  check(j.entries.at(-1).before && j.entries.at(-1).after);
  return j;
}
function credential(r) {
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
    .update(`${kind}:${version}:${r.digest}:${label}:`)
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
  const j = decode(raw);
  check(
    j.version === version &&
      j.kind === kind &&
      j.id === r.id &&
      j.root === c.binding &&
      j.host === host &&
      j.receiptCommitment === hash(r.proof) &&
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
 * @returns {Promise<Receipt>}
 */
export function prepareSyncTransaction(
  root,
  entries,
  revalidate,
  verifyResult,
  beforeBaseline,
) {
  return redact(async () => {
    check(
      typeof revalidate === "function" &&
        (verifyResult === undefined || typeof verifyResult === "function") &&
        (beforeBaseline === undefined || typeof beforeBaseline === "function"),
    );
    const input = capture(entries);
    const c = await context(root);
    const images = [];
    for (const e of input.captured) {
      await checkSpelling(c, e.file);
      const p = await parent(c, e.file);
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
      receiptCommitment: hash(proof),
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
    return receipt;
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
async function workspace(c, id, expected, optional) {
  const s = await inspect(c, work(id));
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
    await mkdir(location(c, work(j.id)), { mode: 0o700 });
    owner = identity(await workspace(c, j.id, undefined, false));
    await syncDir(c, store);
  }
  for (const [i, e] of j.entries.entries()) {
    const pair = [null, null];
    if (changed(e) && e.after) {
      pair[0] = stamp(
        await stageImage(
          c,
          privateFile(j.id, i, "next"),
          e.after,
          e.mode,
          e.gid,
        ),
      );
      if (e.before)
        pair[1] = stamp(
          await stageImage(
            c,
            privateFile(j.id, i, "undo"),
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
    j.id,
    ready ? ready.workspace : null,
    Boolean(decision),
  );
  const cleanup = new Map();
  const evidence = [];
  let prefix = 0,
    ordinal = 0,
    foundBefore = false;
  async function slot(i, name, e, bytes, expectedStamp) {
    const path = privateFile(j.id, i, name);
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
    const listing = await opendir(location(c, work(j.id)));
    let count = 0;
    for await (const entry of listing)
      check(++count <= cleanup.size && cleanup.has(entry.name), "TX_MANUAL");
    check(count === cleanup.size, "TX_MANUAL");
    const end = await workspace(c, j.id, ready.workspace, false);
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
  await workspace(c, j.id, ready.workspace, false);
  const slot = e.before && !e.after ? "deleted" : undoing ? "undo" : "next";
  const imagePath = privateFile(j.id, i, slot);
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
    await checkedPrivate(c, privateFile(j.id, i, "undo"), e, e.before, undo);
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
  await syncDir(c, work(j.id));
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

async function cleanupAndRelease(c, r, record) {
  const { cleanup } = await scan(c, record);
  if (
    record.ready?.workspace &&
    (await workspace(c, r.id, record.ready.workspace, true))
  ) {
    for (const { path, e, bytes, expectedStamp } of cleanup.values()) {
      await workspace(c, r.id, record.ready.workspace, false);
      await checkedPrivate(c, path, e, bytes, expectedStamp);
      await unlink(location(c, path));
    }
    await syncDir(c, work(r.id));
    await workspace(c, r.id, record.ready.workspace, false);
    await rmdir(location(c, work(r.id)));
    await syncDir(c, store);
  }
  await release(c, r, record);
}

/** @param {string} root @param {Receipt} receipt @returns {Promise<{status: "applied" | "committed-cleanup-required"}>} */
export function applySyncTransaction(root, receipt) {
  return redact(async () => {
    const plan = issued.get(receipt);
    check(plan);
    issued.delete(receipt);
    const r = credential(receipt);
    const c = await context(root);
    check(plan.root === c.binding);
    active.add(r.id);
    try {
      const existingStore = await inspect(c, store);
      if (existingStore) await requireRootMount(c, store, existingStore);
      const cache = await inspect(c, ".cache");
      if (cache) await requireRootMount(c, ".cache", cache);
      await storage(c);
      await requireRootMount(c, store, await inspect(c, store));
      await create(c, lock, plan.bytes, 0o600);
      let record = await journal(c, r);
      check(!record.ready && !(await inspect(c, guard(r.id))), "TX_MANUAL");
      await workspace(c, r.id, null, false);
      try {
        await validateCallback(plan.revalidate);
        await scan(c, record);
      } catch (error) {
        // No project mutation or staging has started. Even here only the
        // exact lock we acquired can be removed.
        await workspace(c, r.id, null, false);
        check(!(await inspect(c, guard(r.id))), "TX_MANUAL");
        await release(c, r, record);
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
      await mutate(c, record, last, false);
      if (plan.verifyResult) await validateCallback(plan.verifyResult);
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

/** @param {string} root @param {Receipt} receipt @returns {Promise<{action: Action, stateDigest: string}>} */
export function previewSyncTransactionRecovery(root, receipt) {
  return redact(async () => {
    const r = credential(receipt),
      c = await context(root);
    check(!(await inspect(c, guard(r.id))), "TX_BUSY");
    const { action, stateDigest } = await recovery(c, r);
    check(!(await inspect(c, guard(r.id))), "TX_BUSY");
    return { action, stateDigest };
  });
}

/** @param {string} root @param {Receipt} receipt @param {string} expectedStateDigest @returns {Promise<{action: Action}>} */
export function recoverSyncTransaction(root, receipt, expectedStateDigest) {
  return redact(async () => {
    check(digest(expectedStateDigest));
    const r = credential(receipt),
      c = await context(root),
      claim = guard(r.id);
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
