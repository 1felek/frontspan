// Only linked into the disposable C2 test build. Reuse the checked image codec,
// authenticated phase lines and staged operations, never Sync apply admission.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { opendir, rename, rmdir, unlink } from "node:fs/promises";
import { basename } from "node:path";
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
  checkedPrivate,
  commitment,
  decisionStage,
  encode,
  identity,
  journal,
  parent,
  release,
  scan,
  seal,
  stamp,
  target,
  unchangedLock,
  work,
  workspace,
} from "../src/sync-journal.mjs";
import { sha256Digest } from "../src/config-io.mjs";
import { canonical, row } from "../src/generation-evidence.js";
import { planOperations } from "./runtime-preflight.js";
import {
  assertOriginal,
  fingerprint,
  kind,
  listing,
  mark,
  privateDir,
  retire,
  ticket,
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

async function checkGuards(path) {
  let n = 0;
  for await (const entry of await opendir(path))
    check(
      ++n <= 1024 &&
        entry.name !== "recovery" &&
        !entry.name.endsWith(".recover"),
      "TX_BUSY",
    );
}
export async function noGuard(c) {
  if (await inspect(c, store)) await checkGuards(location(c, store));
  const directory = await inspect(c.home, basename(c.reservation));
  if (directory) {
    privateDir(directory);
    await checkGuards(c.reservation);
  }
}

export async function claimValue(c, s) {
  return [identity(await inspect(c, store)), identity(s)];
}

export async function verifyOwner(
  c,
  custody,
  record,
  owner,
  expected = owner?.expected,
) {
  const { r, dir } = custody;
  const names = [".gitignore", "project.lock"];
  if (owner) {
    const current = await inspect(c, guard(r.id));
    privateDir(current);
    check(fingerprint(owner.stat) === fingerprint(current), "TX_MANUAL");
    await listing(c, guard(r.id), []);
    names.push(`${r.id}.recover`);
  } else await noGuard(c);
  await assertOriginal(c, custody);
  await checkSpelling(c, lock);
  const marker = await read(c, `${store}/.gitignore`, 2);
  check(marker.bytes.equals(Buffer.from("*\n")), "TX_MANUAL");
  const dirStat = await workspace(c, r, record.ready?.workspace ?? null, true);
  if (dirStat) names.push(`${r.id}.${kind}`);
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
  const path = owner?.admission.path ?? ticket(r);
  const pin = await verifyMark(custody, ticket(r), r.planDigest, path);
  if (owner) check(pin === owner.admission.after, "TX_MANUAL");
  marks.set(path, pin);
  marks.set("claim", claim);
  if (owner)
    marks.set("recovery", await verifyMark(custody, "recovery", owner.pin));
  await listing(dir, ".", ["receipt", ...marks.keys()]);
  const storePin = [identity(await inspect(c, store)), fingerprint(marker.s)];
  const workspacePin = dirStat ? fingerprint(dirStat) : null;
  if (expected) {
    check(
      canonical(storePin) === canonical(expected.storePin) &&
        workspacePin === expected.workspacePin &&
        canonical([...marks]) === canonical([...expected.marks]),
      "TX_MANUAL",
    );
  }
  return { marks, storePin, workspacePin };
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
  // The authenticated scan records each target followed by its extant slots.
  // Keep those observations keyed by path across authorized rollback moves.
  const times = Object.create(null);
  let offset = 0;
  for (const entry of record.j.entries) {
    times[entry.file] = result.evidence[offset++];
    for (const image of result.cleanup.values())
      if (image.e === entry) times[image.path] = result.evidence[offset++];
  }
  return { ...result, times };
}

// Only our own removal of a verified slot may advance the directory stamp.
export async function advanceWorkspace(c, record, owner) {
  owner.expected.workspacePin = fingerprint(
    await workspace(c, record.j, record.ready.workspace, false),
  );
}

// Capture the exact live target set on both sides of the authenticated scan.
// Discard may remove staged images without a terminal decision; replaying scan
// after each unlink would mistake our own verified progress for lost staging.
async function targetPins(c, record) {
  const result = [];
  const expected = new Set();
  for (const e of record.j.entries) {
    const image = await target(c, e);
    if (image && e.file !== baseline) expected.add(e.file);
    result.push(
      image ? [fingerprint(image.s), sha256Digest(image.bytes)] : null,
    );
  }
  await checkGeneratedTree(c, "src/generated", expected);
  return canonical(result);
}

export async function closeTransaction(
  c,
  custody,
  record,
  owner,
  aborting = false,
) {
  const { r } = custody;
  const { marks, storePin, workspacePin } = await verifyOwner(
    c,
    custody,
    record,
    owner,
  );
  const [storeId, marker] = storePin;
  // A verified pre-stage abort never owns the conflicting live targets.
  if (aborting) check(!record.ready && !record.decision && !owner, "TX_MANUAL");
  const pins = aborting ? null : await targetPins(c, record);
  const { cleanup: remaining, times } = aborting
    ? { cleanup: new Map() }
    : await inspectPrefix(c, record);
  if (owner)
    check(canonical(times) === canonical(owner.expected.times), "TX_MANUAL");
  const workspacePath = work(r);
  let staged = workspacePin !== null;
  check(staged || !remaining.size, "TX_MANUAL");
  let guarded = Boolean(owner);
  let locked = true;
  const verify = async () => {
    if (!aborting) check((await targetPins(c, record)) === pins, "TX_MANUAL");
    check(
      identity(await inspect(c, store)) === storeId &&
        fingerprint((await read(c, `${store}/.gitignore`, 2)).s) === marker,
      "TX_MANUAL",
    );
    if (staged) {
      await workspace(c, r, record.ready.workspace, false);
      await listing(c, workspacePath, remaining.keys());
      for (const image of remaining.values()) {
        const { path, e, bytes, expectedStamp } = image;
        const s = await checkedPrivate(c, path, e, bytes, expectedStamp);
        check(times[path] === String(s.ctimeNs), "TX_MANUAL");
      }
    } else check(!(await inspect(c, workspacePath)), "TX_MANUAL");
    if (locked) {
      const { marks: current } = await verifyOwner(c, custody, record, owner);
      check(canonical([...current]) === canonical([...marks]), "TX_MANUAL");
    } else {
      const names = [".gitignore"];
      if (guarded) {
        const path = guard(r.id);
        await listing(c, path, []);
        check(
          fingerprint(await inspect(c, path)) === fingerprint(owner.stat),
          "TX_MANUAL",
        );
        names.push(`${r.id}.recover`);
      }
      await listing(c, store, names);
    }
  };
  for (const [name, image] of remaining) {
    await verify();
    await unlink(location(c, image.path));
    remaining.delete(name);
    if (owner) await advanceWorkspace(c, record, owner);
  }
  if (staged) {
    await syncDir(c, workspacePath);
    await verify();
    await rmdir(location(c, workspacePath));
    staged = false;
    if (owner) owner.expected.workspacePin = null;
    await syncDir(c, store);
  }
  await verify();
  await release(c, r, record);
  locked = false;
  await retire(
    c,
    custody,
    marks,
    verify,
    owner &&
      (async () => {
        await rmdir(location(c, guard(r.id)));
        guarded = false;
        await syncDir(c, store);
      }),
  );
}

// Bind the future lock inode before publication. A crash on the wrong side
// of rename leaves a decision stage/anchor mismatch, never a guessed commit.
export async function publish(c, custody, record, decision, owner) {
  const { r } = custody;
  const { marks } = await verifyOwner(c, custody, record, owner);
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
  const decisionPin = await mark(custody, "decision", [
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
  if (owner)
    owner.expected.marks = new Map([["decision", decisionPin], ...marks]);
  return published;
}
