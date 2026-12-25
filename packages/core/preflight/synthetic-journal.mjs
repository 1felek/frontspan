// Only linked into the disposable C2 test build. Reuse the checked image codec,
// authenticated phase lines and staged operations, never Sync apply admission.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { opendir, rename } from "node:fs/promises";
import process from "node:process";
import {
  check,
  create,
  guard,
  hash,
  host,
  inspect,
  location,
  lock,
  maxJournal,
  mode,
  read,
  same,
  session,
  store,
  syncDir,
} from "../src/config-transaction.mjs";
import {
  baseline,
  changed,
  checkGeneratedTree,
  checkSpelling,
  commitment,
  decisionStage,
  encode,
  identity,
  journal,
  parent,
  scan,
  seal,
  stamp,
  target,
  unchangedLock,
  work,
} from "../src/sync-journal.mjs";
import { sha256Digest } from "../src/config-io.mjs";
import { canonical, row } from "../src/generation-evidence.js";
import { planOperations } from "./runtime-preflight.js";
import {
  assertOriginal,
  kind,
  listing,
  mark,
  privateDir,
  verifyMark,
} from "./synthetic-custody.mjs";

export async function images(c, plan, inputs, targets) {
  const entries = [];
  for (const { path, beforeDigest, afterDigest } of plan.operations) {
    const p = await parent(c, path);
    const old = await target(c, { file: path, parent: p });
    const after = Buffer.from(
      path === baseline ? inputs.candidateLock : inputs.output[path],
    );
    check(
      hash(p) === plan.parentBindings[path] &&
        (old
          ? hash(stamp(old.s)) === targets[path]?.identity
          : targets[path] === null) &&
        (old ? sha256Digest(old.bytes) : null) === beforeDigest &&
        sha256Digest(after) === afterDigest,
      "TX_CONFLICT",
    );
    entries.push({
      file: path,
      parent: p,
      old: old ? stamp(old.s) : null,
      mode: old ? mode(old.s) : 0o600,
      gid: old ? Number(old.s.gid) : process.getegid(),
      before: old?.bytes ?? null,
      after,
    });
  }
  return entries;
}

export function issue(c, planDigest, entries, custody) {
  const id = randomUUID(),
    proof = randomUUID(),
    version = 1;
  const bytes = encode({
    kind,
    version,
    id,
    root: c.binding,
    planDigest,
    custody,
    host,
    session,
    pid: process.pid,
    receiptCommitment: commitment(kind, proof, c.binding, planDigest),
    entries,
  });
  check(bytes.length <= maxJournal);
  const receipt = {
    kind,
    version,
    id,
    proof,
    projectBinding: c.binding,
    planDigest,
    custody,
    digest: sha256Digest(bytes),
  };
  return { bytes, receipt };
}

// The envelope and phase MACs are necessary but not sufficient. Reconstruct
// the only permitted transition from the journal's own authenticated images.
export async function decodeTransition(c, r) {
  const record = await journal(c, r);
  const { j, ready, decision, bytes } = record;
  row(
    j,
    "kind",
    "version",
    "id",
    "root",
    "planDigest",
    "custody",
    "host",
    "session",
    "pid",
    "receiptCommitment",
    "entries",
  );
  check(
    j.kind === kind &&
      j.version === 1 &&
      j.planDigest === r.planDigest &&
      canonical(j.custody) === canonical(r.custody) &&
      j.entries.length === 6,
    "TX_MANUAL",
  );
  const parts = [encode(j)];
  if (ready) parts.push(seal(r, "ready", ready));
  if (decision) parts.push(seal(r, "decision", decision));
  check(Buffer.concat(parts).equals(bytes), "TX_MANUAL");
  const pair = j.entries.at(-1);
  const artifacts = Object.fromEntries(
    j.entries.slice(0, -1).map((e) => [e.file, e.after?.toString("utf8")]),
  );
  const ops = planOperations(
    pair.before.toString("utf8"),
    pair.after.toString("utf8"),
    artifacts,
  );
  for (const [i, e] of j.entries.entries()) {
    const op = ops[i];
    check(
      e.file === op.path &&
        (e.before ? sha256Digest(e.before) : null) === op.beforeDigest &&
        e.after &&
        sha256Digest(e.after) === op.afterDigest,
      "TX_MANUAL",
    );
  }
  return record;
}

export async function noGuard(c) {
  const directory = await inspect(c, store);
  if (!directory) return;
  let n = 0;
  for await (const entry of await opendir(location(c, store))) {
    check(++n <= 1024 && !entry.name.endsWith(".recover"), "TX_BUSY");
  }
}

export async function claimValue(c, s) {
  return [identity(await inspect(c, store)), identity(s)];
}

export async function verifyOwner(c, custody, record, owner) {
  const { r, dir } = custody;
  const names = [".gitignore", "project.lock"];
  if (owner) {
    const current = await inspect(c, guard(r.id));
    privateDir(current);
    check(same(owner.stat, current), "TX_MANUAL");
    await listing(c, guard(r.id), []);
    names.push(`${r.id}.recover`);
  } else await noGuard(c);
  await assertOriginal(c, custody);
  await checkSpelling(c, lock);
  const marker = await read(c, `${store}/.gitignore`, 2);
  check(marker.bytes.equals(Buffer.from("*\n")), "TX_MANUAL");
  if (record.ready && (await inspect(c, work(r))))
    names.push(`${r.id}.${kind}`);
  await listing(c, store, names);
  await unchangedLock(c, r, record);
  const marks = new Map();
  const claim = await verifyMark(
    custody,
    "claim",
    record.decision ? undefined : await claimValue(c, record.s),
  );
  if (record.decision) {
    marks.set(
      "decision",
      await verifyMark(custody, "decision", [
        claim,
        ...(await claimValue(c, record.s)),
        sha256Digest(record.bytes),
      ]),
    );
  }
  marks.set("claim", claim);
  if (owner)
    marks.set("recovery", await verifyMark(custody, "recovery", owner.pin));
  await listing(dir, ".", ["receipt", ...marks.keys()]);
  return marks;
}

export async function inspectPrefix(c, record, rollingBack = 0) {
  const result = await scan(c, record, rollingBack);
  let ordinal = 0;
  const expected = new Set();
  for (const e of record.j.entries) {
    if (changed(e)) ordinal++;
    if (e.file !== baseline && (e.before || ordinal <= result.prefix))
      expected.add(e.file);
  }
  await checkGeneratedTree(c, "src/generated", expected);
  return result;
}

// Bind the future lock inode before publication. A crash on the wrong side
// of rename leaves a decision stage/anchor mismatch, never a guessed commit.
export async function publish(c, custody, record, decision, owner) {
  const { r } = custody;
  const marks = await verifyOwner(c, custody, record, owner);
  const path = decisionStage(r.id);
  const bytes = Buffer.concat([record.bytes, seal(r, "decision", decision)]);
  check(bytes.length <= maxJournal, "TX_MANUAL");
  const created = await create(c, path, bytes, 0o600);
  const staged = await read(c, path, maxJournal);
  check(
    same(created, staged.s) &&
      mode(staged.s) === 0o600 &&
      staged.bytes.equals(bytes),
    "TX_MANUAL",
  );
  await mark(custody, "decision", [
    marks.get("claim"),
    ...(await claimValue(c, created)),
    sha256Digest(bytes),
  ]);
  await assertOriginal(c, custody);
  await unchangedLock(c, r, record);
  await rename(location(c, path), location(c, lock));
  await syncDir(c, store);
  const published = await decodeTransition(c, r);
  check(
    same(published.s, created) && published.bytes.equals(bytes),
    "TX_MANUAL",
  );
  return published;
}
