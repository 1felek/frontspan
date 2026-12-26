// Internal to the validated config planner. Neither journal bytes nor checkout
// metadata are a recovery credential. Do not expose these as path-write APIs.
// Caller retires the receipt on acknowledged apply/recovery; there is no
// trusted on-disk revocation or completed-transaction history. This protocol
// is for cooperating writers on a local POSIX filesystem, not hostile rename
// races. rename is atomic per file only. fsync is not a hardware guarantee;
// ownership and permission bits are checked, ACLs/xattrs are not cloned.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fs } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { isProjectPath, sha256Digest } from "./config-io.mjs";

const store = ".cache/frontspan-transactions";
const lock = `${store}/project.lock`;
const maxFile = 256 * 1024;
const maxTotal = 16 * 1024 * 1024; // sum of all before/after images
const maxJournal = 24 * 1024 * 1024;
const session = randomUUID(); // distinguishes isolates, including worker threads
const host = hash(hostname());
const issued = new WeakMap();
const active = new Set();
const messages = {
  TX_INVALID: "Invalid transaction input or recovery receipt.",
  TX_CONFLICT: "Transaction state does not match the approved plan.",
  TX_BUSY: "Another project transaction may be active.",
  TX_MANUAL: "Transaction state cannot be safely recovered automatically.",
  TX_REVALIDATE: "The planner did not revalidate this transaction.",
  TX_IO: "Transaction filesystem operation failed.",
};
class TransactionError extends Error {
  constructor(code) {
    super(messages[code]);
    this.code = code;
  }
}
function check(value, code = "TX_INVALID") {
  if (!value) throw new TransactionError(code);
}
async function redact(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TransactionError) throw e;
    throw new TransactionError("TX_IO");
  }
}
function hash(text) {
  return sha256Digest(Buffer.from(text));
}
const uuid = (id) =>
  typeof id === "string" &&
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id);
const digest = (s) => typeof s === "string" && /^sha256:[0-9a-f]{64}$/u.test(s);
const same = (a, b) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const mode = (s) => Number(s.mode & 0o7777n);
const stat = (path) => lstat(path, { bigint: true });
const location = (c, path) => join(c.root, path);
const scratch = (id) => `${store}/${id}.stage`;
const guard = (id) => `${store}/${id}.recover`;

// Fold only for exclusion. Never use an alias to authenticate or remove a claim.
const fold = (s) =>
  s.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
async function requireAbsent(path) {
  try {
    await stat(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new TransactionError("TX_BUSY");
}

async function context(projectRoot) {
  check(
    typeof projectRoot === "string" &&
      projectRoot.trim() &&
      typeof process.geteuid === "function",
  );
  const requested = resolve(projectRoot);
  check(!(await stat(requested)).isSymbolicLink());
  const root = await realpath(requested);
  const s = await stat(root);
  check(s.isDirectory());
  const physical = [s.dev, s.ino, s.birthtimeNs].map(String);
  // A foreign reservation can outlive the in-tree mutex at either end of
  // an interrupted writer. Never open, follow, or remove it from a legacy path.
  const reservation = join(
    dirname(root),
    `.frontspan-${hash(JSON.stringify(physical)).slice(7)}`,
  );
  return {
    root,
    stat: s,
    binding: hash(JSON.stringify([root, ...physical])),
    reservation,
    async requireUnreserved() {
      await requireAbsent(reservation);
      // Recovery guards can outlive both the mutex and external custody.
      // Check before storage creation and again under the apply mutex.
      await this.requireNoGuards();
    },
    async requireNoGuards(relative = store, includeRecovery = false) {
      const directory = await inspect(this, relative);
      if (!directory) return;
      const path = location(this, relative);
      if (includeRecovery) await requireAbsent(join(path, "recovery"));
      let count = 0;
      for await (const entry of await opendir(path)) {
        const name = fold(entry.name);
        check(
          ++count <= 1024 &&
            !name.endsWith(".recover") &&
            (!includeRecovery || name !== "recovery"),
          "TX_BUSY",
        );
        // Native lookup can recognize aliases beyond portable Unicode folding.
        // Probe the reserved spelling without following the final component.
        const stem = name.split(".", 1)[0];
        if (uuid(stem)) await requireAbsent(join(path, `${stem}.recover`));
      }
      const end = await inspect(this, relative);
      check(
        end && same(directory, end) && directory.ctimeNs === end.ctimeNs,
        "TX_BUSY",
      );
    },
  };
}
// Re-walk even private paths before each operation; do not follow a replaced
// ancestor, accept another mount, or treat a shared cache as private storage.
async function inspect(c, relative) {
  const root = await stat(c.root);
  check(
    same(root, c.stat) &&
      root.isDirectory() &&
      (await realpath(c.root)) === c.root,
    "TX_CONFLICT",
  );
  if (!relative || relative === ".") return root;
  let path = "";
  for (const segment of relative.split("/")) {
    path = path ? `${path}/${segment}` : segment;
    let s;
    try {
      s = await stat(location(c, path));
    } catch (e) {
      if (e.code === "ENOENT") return undefined;
      throw e;
    }
    check(
      !s.isSymbolicLink() &&
        s.dev === root.dev &&
        (path === relative || s.isDirectory()),
      "TX_CONFLICT",
    );
    if (path === store)
      check(
        s.isDirectory() &&
          mode(s) === 0o700 &&
          s.uid === BigInt(process.geteuid()),
        "TX_MANUAL",
      );
    if (path === relative) {
      check(
        (await realpath(location(c, path))) === location(c, path),
        "TX_CONFLICT",
      );
      return s;
    }
  }
}
async function syncDir(c, path) {
  const s = await inspect(c, path);
  check(s?.isDirectory(), "TX_CONFLICT");
  const h = await open(
    location(c, path),
    fs.O_RDONLY | fs.O_DIRECTORY | fs.O_NOFOLLOW,
  );
  try {
    check(same(s, await h.stat({ bigint: true })), "TX_CONFLICT");
    await h.sync();
  } finally {
    await h.close();
  }
}
async function storage(c) {
  for (const path of [".cache", store]) {
    if (!(await inspect(c, path))) {
      try {
        await mkdir(location(c, path), { mode: 0o700 });
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
    }
    check((await inspect(c, path))?.isDirectory(), "TX_CONFLICT");
    await syncDir(c, dirname(path));
  }
  // Consumer repositories need not ignore .cache. Keep transaction images out
  // of ordinary Git staging without editing any authored ignore file.
  const marker = store + "/.gitignore",
    contents = Buffer.from("*\n");
  if (!(await inspect(c, marker))) {
    try {
      await create(c, marker, contents, 0o600);
    } catch (e) {
      if (!(e instanceof TransactionError && e.code === "TX_MANUAL")) throw e;
    }
  }
  check(
    (await read(c, marker, contents.length)).bytes.equals(contents),
    "TX_MANUAL",
  );
}
function regular(s) {
  check(
    s?.isFile() &&
      s.nlink === 1n &&
      s.uid === BigInt(process.geteuid()) &&
      !(mode(s) & 0o7111) &&
      (mode(s) & 0o600) === 0o600,
    "TX_CONFLICT",
  );
}
async function read(c, path, max) {
  const s = await inspect(c, path);
  regular(s);
  check(s.size <= BigInt(max), "TX_CONFLICT");
  const h = await open(
    location(c, path),
    fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK,
  );
  try {
    const first = await h.stat({ bigint: true });
    check(same(s, first) && first.ctimeNs === s.ctimeNs, "TX_CONFLICT");
    const bytes = Buffer.alloc(Number(s.size));
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await h.read(bytes, pos, bytes.length - pos, pos);
      check(bytesRead, "TX_CONFLICT");
      pos += bytesRead;
    }
    const end = await inspect(c, path);
    check(
      end && same(s, end) && s.ctimeNs === end.ctimeNs && s.size === end.size,
      "TX_CONFLICT",
    );
    return { s, bytes };
  } finally {
    await h.close();
  }
}
async function create(c, path, bytes, permissions, gid) {
  check((await inspect(c, dirname(path)))?.isDirectory(), "TX_CONFLICT");
  let h;
  try {
    h = await open(
      location(c, path),
      fs.O_CREAT | fs.O_EXCL | fs.O_WRONLY | fs.O_NOFOLLOW,
      0o600,
    );
  } catch (e) {
    if (e.code === "EEXIST")
      throw new TransactionError(path === lock ? "TX_BUSY" : "TX_MANUAL");
    throw e;
  }
  let s;
  try {
    s = await h.stat({ bigint: true });
    if (gid !== undefined && Number(s.gid) !== gid)
      await h.chown(Number(s.uid), gid);
    await h.chmod(permissions);
    await h.writeFile(bytes);
    await h.sync();
  } finally {
    await h.close();
  }
  await syncDir(c, dirname(path));
  return s;
}

function pathAllowed(path) {
  if (
    typeof path !== "string" ||
    !isProjectPath(path) ||
    !path.endsWith(".json")
  )
    return false;
  if (path === "frontspan.config.json") return true;
  const p = path.normalize("NFC").toLowerCase();
  return (
    path.startsWith("frontspan/") &&
    !p
      .split("/")
      .some(
        (x) =>
          x.startsWith(".") ||
          [
            "node_modules",
            "dist",
            "build",
            "coverage",
            "vendor",
            "generated",
          ].includes(x),
      ) &&
    !/^frontspan\/(?:contracts\/|modules\/|frontspan\.lock\.json$)/u.test(p) &&
    !/(?:^|\/)(?:package(?:-lock)?|tsconfig|jsconfig|npm-shrinkwrap)\.json$/u.test(
      p,
    )
  );
}
function snapshot(changes) {
  check(Array.isArray(changes) && changes.length > 0 && changes.length <= 1024);
  const seen = new Set();
  let total = 0;
  return changes
    .map(({ file, before, after }) => {
      check(pathAllowed(file));
      const key = file.normalize("NFC").toLowerCase();
      check(!seen.has(key));
      seen.add(key);
      check(
        typeof before === "string" &&
          typeof after === "string" &&
          before !== after,
      );
      for (const text of [before, after]) {
        check(text.length <= maxFile && text.isWellFormed());
        const n = Buffer.byteLength(text);
        total += n;
        check(n <= maxFile && total <= maxTotal);
      }
      return { file, before, after };
    })
    .sort((a, b) => (a.file < b.file ? -1 : 1));
}
function credential(receipt) {
  const id = receipt?.id,
    d = receipt?.digest;
  const proof = receipt?.proof;
  check(uuid(id) && digest(d) && uuid(proof));
  return { id, digest: d, proof };
}
function encode(record) {
  // Base64 avoids JSON escape amplification; the digest covers the exact envelope.
  return Buffer.from(
    JSON.stringify({
      ...record,
      changes: record.changes.map(({ file, before, after, mode, gid }) => [
        file,
        Buffer.from(before).toString("base64"),
        Buffer.from(after).toString("base64"),
        mode,
        gid,
      ]),
    }),
  );
}
/** @typedef {Readonly<{ file: string, before: string, after: string }>} Change */
/** @typedef {Readonly<{ id: string, digest: string, proof: string }>} Receipt */
/** @typedef {{ action: "rollback" | "discard" }} Recovery */
/**
 * Read-only. The planner must supply existing, semantically validated authored replacements.
 * @param {string} projectRoot
 * @param {readonly Change[]} changes
 * @returns {Promise<Receipt>}
 */
export function prepareTransaction(projectRoot, changes) {
  return redact(async () => {
    const entries = snapshot(changes);
    const c = await context(projectRoot);
    for (const e of entries) {
      const { s, bytes } = await read(c, e.file, maxFile);
      check(bytes.equals(Buffer.from(e.before)), "TX_CONFLICT");
      e.mode = mode(s);
      e.gid = Number(s.gid);
    }
    const id = randomUUID();
    const proof = randomUUID();
    const record = {
      version: 1,
      id,
      receiptCommitment: hash(proof),
      root: c.binding,
      host,
      pid: process.pid,
      session,
      changes: entries,
    };
    const bytes = encode(record);
    check(bytes.length <= maxJournal);
    const receipt = Object.freeze({ id, digest: sha256Digest(bytes), proof });
    issued.set(receipt, record);
    return receipt;
  });
}
async function journal(c, r) {
  const { s, bytes } = await read(c, lock, maxJournal);
  check(mode(s) === 0o600 && sha256Digest(bytes) === r.digest, "TX_INVALID");
  const j = JSON.parse(bytes.toString("utf8"));
  check(
    j.version === 1 &&
      j.id === r.id &&
      j.receiptCommitment === hash(r.proof) &&
      j.root === c.binding &&
      j.host === host &&
      uuid(j.session) &&
      Number.isSafeInteger(j.pid) &&
      j.pid > 0,
  );
  const entries = j.changes.map(([file, b, a, permissions, gid]) => ({
    file,
    before: Buffer.from(b, "base64").toString("utf8"),
    after: Buffer.from(a, "base64").toString("utf8"),
    mode: permissions,
    gid,
  }));
  snapshot(entries);
  return { ...j, changes: entries };
}
async function unlinkJournal(c, r) {
  await journal(c, r);
  await unlink(location(c, lock));
  await syncDir(c, store);
}
async function state(c, e) {
  const { s, bytes } = await read(c, e.file, maxFile);
  check(mode(s) === e.mode && Number(s.gid) === e.gid, "TX_CONFLICT");
  if (bytes.equals(Buffer.from(e.before))) return "before";
  if (bytes.equals(Buffer.from(e.after))) return "after";
  throw new TransactionError("TX_CONFLICT");
}
async function stage(c, j) {
  const path = scratch(j.id);
  if (!(await inspect(c, path))) return false;
  const { s, bytes } = await read(c, path, maxFile);
  check(
    j.changes.some(
      (e) =>
        e.mode === mode(s) &&
        e.gid === Number(s.gid) &&
        (bytes.equals(Buffer.from(e.before)) ||
          bytes.equals(Buffer.from(e.after))),
    ),
    "TX_MANUAL",
  );
  return true;
}
async function stageImage(c, path, bytes, permissions, gid) {
  await create(c, path, bytes, permissions, gid);
  const staged = await read(c, path, maxFile);
  check(
    staged.bytes.equals(bytes) &&
      mode(staged.s) === permissions &&
      Number(staged.s.gid) === gid,
    "TX_CONFLICT",
  );
  return staged.s;
}
async function replace(c, id, e, from, to) {
  const path = scratch(id);
  await stageImage(c, path, Buffer.from(e[to]), e.mode, e.gid);
  check((await state(c, e)) === from, "TX_CONFLICT");
  await rename(location(c, path), location(c, e.file));
  await syncDir(c, dirname(e.file));
  await syncDir(c, store);
}
/**
 * One-shot, same isolate; revalidate must resolve to void or literal true.
 * @param {string} projectRoot
 * @param {Receipt} receipt
 * @param {readonly Change[]} changes
 * @param {() => void | boolean | Promise<void | boolean>} revalidate
 * @param {() => Promise<void>} [verifyResult]
 * @returns {Promise<{status: "applied"}>}
 */
export function applyTransaction(
  projectRoot,
  receipt,
  changes,
  revalidate,
  verifyResult,
) {
  return redact(async () => {
    const j = issued.get(receipt);
    check(j && typeof revalidate === "function");
    const entries = snapshot(changes);
    check(
      entries.length === j.changes.length &&
        entries.every((e, i) =>
          ["file", "before", "after"].every((k) => e[k] === j.changes[i][k]),
        ),
    );
    issued.delete(receipt);
    const c = await context(projectRoot);
    check(c.binding === j.root);
    active.add(j.id);
    try {
      await c.requireUnreserved();
      await storage(c);
      await create(c, lock, encode(j), 0o600);
      let started = false;
      try {
        await c.requireUnreserved();
        let valid;
        try {
          valid = await revalidate();
        } catch {
          throw new TransactionError("TX_REVALIDATE");
        }
        check(valid === undefined || valid === true, "TX_REVALIDATE");
        for (const e of j.changes)
          check((await state(c, e)) === "before", "TX_CONFLICT");
        check(
          !(await inspect(c, scratch(j.id))) &&
            !(await inspect(c, guard(j.id))),
          "TX_MANUAL",
        );
        await journal(c, receipt);
        started = true;
        for (const e of j.changes) await replace(c, j.id, e, "before", "after");
        for (const e of j.changes)
          check((await state(c, e)) === "after", "TX_CONFLICT");
        if (verifyResult) {
          try {
            await verifyResult();
          } catch {
            throw new TransactionError("TX_REVALIDATE");
          }
        }
      } catch (e) {
        if (!started) await unlinkJournal(c, receipt);
        throw e;
      }
      await unlinkJournal(c, receipt);
      return { status: "applied" };
    } finally {
      active.delete(j.id);
    }
  });
}
function inactive(j) {
  if (j.session === session) {
    check(!active.has(j.id), "TX_BUSY");
    return;
  }
  // PID reuse is a conservative busy result; never steal by age. Local FS only.
  try {
    process.kill(j.pid, 0);
  } catch (e) {
    if (e.code === "ESRCH") return;
  }
  throw new TransactionError("TX_BUSY");
}
async function planRecovery(c, r) {
  const j = await journal(c, r);
  inactive(j);
  const undo = [];
  let old = 0;
  for (const e of j.changes) {
    if ((await state(c, e)) === "after") {
      // Apply moves forward, rollback moves backward. A non-prefix output
      // could only be an external change, even if its bytes look familiar.
      check(old === 0, "TX_CONFLICT");
      undo.push(e);
    } else old++;
  }
  const staged = await stage(c, j);
  // Removing the journal after full verification is the commit point. Even a
  // complete after-image with a pending journal may not have passed validation.
  const action = undo.length ? "rollback" : "discard";
  const stateDigest = hash(
    JSON.stringify([r.digest, action, undo.length, staged]),
  );
  return { j, undo, staged, action, stateDigest };
}
/**
 * Read-only; reports action but neither journal content nor filesystem paths.
 * @param {string} projectRoot
 * @param {Receipt} receipt
 * @returns {Promise<Recovery & {stateDigest: string}>}
 */
export function previewTransactionRecovery(projectRoot, receipt) {
  return redact(async () => {
    const r = credential(receipt),
      c = await context(projectRoot);
    await c.requireNoGuards();
    check(!(await inspect(c, guard(r.id))), "TX_BUSY");
    const { action, stateDigest } = await planRecovery(c, r);
    await c.requireNoGuards();
    return { action, stateDigest };
  });
}
/**
 * Explicit recovery only. A crashed recovery holding its claim needs manual inspection.
 * @param {string} projectRoot
 * @param {Receipt} receipt
 * @param {string} [expectedStateDigest]
 * @returns {Promise<Recovery>}
 */
export function recoverTransaction(projectRoot, receipt, expectedStateDigest) {
  return redact(async () => {
    const r = credential(receipt),
      c = await context(projectRoot);
    const claim = guard(r.id);
    await c.requireUnreserved();
    await planRecovery(c, r); // no filesystem mutation on invalid evidence or divergence
    try {
      await mkdir(location(c, claim), { mode: 0o700 });
    } catch (e) {
      if (e.code === "EEXIST") throw new TransactionError("TX_BUSY");
      throw e;
    }
    const owner = await inspect(c, claim);
    try {
      const { j, undo, staged, action, stateDigest } = await planRecovery(c, r);
      check(
        expectedStateDigest === undefined ||
          stateDigest === expectedStateDigest,
        "TX_CONFLICT",
      );
      if (staged && (await stage(c, j))) {
        await unlink(location(c, scratch(j.id)));
        await syncDir(c, store);
      }
      if (action === "rollback")
        for (const e of undo.reverse())
          await replace(c, j.id, e, "after", "before");
      for (const e of j.changes)
        check((await state(c, e)) === "before", "TX_CONFLICT");
      await unlinkJournal(c, r);
      return { action };
    } finally {
      const s = await inspect(c, claim);
      check(s?.isDirectory() && owner && same(owner, s), "TX_MANUAL");
      await rmdir(location(c, claim));
    }
  });
}

// Internal foundation shared by the two distinct journal protocols. Do not
// re-export these from a package entry point; callers supply checked paths.
async function appendLock(c, observed, bytes) {
  const h = await open(
    location(c, lock),
    fs.O_WRONLY | fs.O_APPEND | fs.O_NOFOLLOW | fs.O_NONBLOCK,
  );
  try {
    const current = await inspect(c, lock);
    const opened = await h.stat({ bigint: true });
    for (const s of [current, opened]) {
      regular(s);
      check(
        same(observed, s) &&
          observed.ctimeNs === s.ctimeNs &&
          observed.size === s.size,
        "TX_MANUAL",
      );
    }
    await h.writeFile(bytes);
    await h.sync();
  } finally {
    await h.close();
  }
}

export {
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
};
