// Non-emitted C2 mechanics for disposable fixtures only. No provider, runtime
// composition, terminal, or service renderer. The test harness supplies opaque
// verified capture/inventory pins and separate historical decisions, not URLs.
import { rmdir } from "node:fs/promises";
import process from "node:process";
import {
  check,
  create,
  digest,
  guard,
  hash,
  inspect,
  location,
  lock,
  maxFile,
  maxTotal,
  redact,
  same,
  storage,
  store,
  syncDir,
} from "../src/config-transaction.mjs";
import {
  changed,
  cleanupWorkspace,
  mutate,
  observeTransitionTargets,
  observeTransitionWriter,
  recordPhase,
  release,
  requireRootMount,
  stage,
} from "../src/sync-journal.mjs";
import { canonical, exact, map, row } from "../src/generation-evidence.js";
import { planOperations } from "./runtime-preflight.js";
import {
  assertOriginal,
  exclusiveDirectory,
  fingerprint,
  load,
  mark,
  retain,
  retire,
  sandbox,
} from "./synthetic-custody.mjs";
import {
  claimValue,
  decodeTransition,
  images,
  inspectPrefix,
  issue,
  noGuard,
  publish,
  verifyOwner,
} from "./synthetic-journal.mjs";

async function capture(c, recapture, phase, approved) {
  const response = await recapture(
    Object.freeze({ phase, projectBinding: c.binding, planDigest: approved }),
  );
  const { subject, accepted, approval } = row(
    response,
    "subject",
    "accepted",
    "approval",
  );
  check(accepted === true && approval === approved, "TX_REVALIDATE");
  const inputs = row(
    exact(subject, false, maxTotal),
    "baselineLock",
    "candidateLock",
    "output",
    "evidence",
  );
  // Semantic verification belongs to the detached replay fixture. Bind all
  // records, not a caller-supplied plan digest or an abbreviated comparison.
  const evidence = row(
    inputs.evidence,
    "baseline",
    "candidate",
    "admissionDigest",
    "classification",
    "changes",
    "impactedEndpoints",
    "impactedArtifacts",
    "artifacts",
  );
  check(
    digest(evidence.admissionDigest) &&
      evidence.classification === "review-required",
  );
  for (const role of ["baseline", "candidate"]) {
    const side = map(evidence[role]);
    const lockText = inputs[`${role}Lock`];
    const lockData = exact(lockText, true, maxFile);
    check(
      side.mode === (role === "baseline" ? "types" : "validated-services") &&
        side.lockDigest === hash(lockText) &&
        canonical(side.artifacts) === canonical(lockData.artifacts),
    );
    const { revision, files } = row(side.capture, "revision", "files");
    check(
      digest(revision) &&
        map(files)["frontspan/frontspan.lock.json"]?.digest === side.lockDigest,
    );
    map(map(side.packages).entries);
  }
  return inputs;
}

async function plan(c, recapture, approved, locked) {
  const start = locked ? null : await observeTransitionWriter(c.root);
  if (!locked) await c.requireUnreserved();
  const inputs = await capture(
    c,
    recapture,
    locked ? "locked" : approved ? "prepare" : "preview",
    approved,
  );
  const operations = planOperations(
    inputs.baselineLock,
    inputs.candidateLock,
    inputs.output,
  );
  const observed = await observeTransitionTargets(
    c.root,
    c.binding,
    operations,
  );
  const projectBinding = c.binding;
  const writerStateDigest = hash(
    canonical({ projectBinding, ...observed, foreignWriterState: "clear" }),
  );
  const transition = {
    version: 1,
    projectBinding,
    ...inputs.evidence,
    operations,
    parentBindings: observed.parentBindings,
    writerStateDigest,
  };
  const planDigest = hash(canonical(transition));
  if (approved) check(approved === planDigest, "TX_REVALIDATE");
  const entries = await images(c, transition, inputs, observed.targets);
  check(
    canonical(await observeTransitionTargets(c.root, c.binding, operations)) ===
      canonical(observed),
    "TX_CONFLICT",
  );
  if (!locked) {
    await c.requireUnreserved();
    check(
      (await observeTransitionWriter(c.root)).stateDigest === start.stateDigest,
      "TX_CONFLICT",
    );
  }
  return { entries, planDigest, inputs };
}

export function preview(root, recapture) {
  return redact(
    async () =>
      (await plan(await sandbox(root), recapture, null, false)).planDigest,
  );
}

async function finish(c, custody, record, owner) {
  const marks = await verifyOwner(c, custody, record, owner);
  await inspectPrefix(c, record);
  await cleanupWorkspace(c, custody.r, record);
  // A successful workspace cleanup does not prove custody remained intact.
  const after = await verifyOwner(c, custody, record, owner);
  check(canonical([...after]) === canonical([...marks]), "TX_MANUAL");
  await release(c, custody.r, record);
  await assertOriginal(c, custody);
  if (owner) {
    const path = guard(custody.r.id);
    check(same(await inspect(c, path), owner.stat), "TX_MANUAL");
    await rmdir(location(c, path));
    await syncDir(c, store);
  }
  await retire(c, custody, marks);
}

export function apply(root, recapture, approved, consent) {
  return redact(async () => {
    check(consent === true && digest(approved));
    const c = await sandbox(root);
    const prepared = await plan(c, recapture, approved, false);
    const custody = await retain(c, (ids) =>
      issue(c, approved, prepared.entries, ids),
    );
    const { r, bytes } = custody;
    await observeTransitionWriter(c.root);
    await assertOriginal(c, custody);
    await storage(c);
    await requireRootMount(c, store, await inspect(c, store));
    const created = await create(c, lock, bytes, 0o600);
    let record = await decodeTransition(c, r);
    check(same(created, record.s) && bytes.equals(record.bytes), "TX_MANUAL");
    await assertOriginal(c, custody);
    await mark(custody, "claim", await claimValue(c, created));
    await verifyOwner(c, custody, record);
    try {
      await plan(c, recapture, approved, true);
      await inspectPrefix(c, record);
    } catch (error) {
      // This is the only safe abort: our original, authenticated mutex, no
      // workspace or guard, and no attempt to stage even the first image.
      const marks = await verifyOwner(c, custody, record);
      await release(c, r, record);
      await retire(c, custody, marks);
      throw error;
    }
    await verifyOwner(c, custody, record);
    record = await recordPhase(c, r, record, "ready", await stage(c, record.j));
    const entries = record.j.entries;
    let prefix = 0;
    for (const [i, e] of entries.entries()) {
      if (i === entries.length - 1) {
        const current = await capture(c, recapture, "before-lock", approved);
        check(
          canonical(current) === canonical(prepared.inputs),
          "TX_REVALIDATE",
        );
      }
      await verifyOwner(c, custody, record);
      check((await inspectPrefix(c, record)).prefix === prefix, "TX_CONFLICT");
      await mutate(c, record, i, false);
      if (changed(e)) prefix++;
    }
    check((await inspectPrefix(c, record)).prefix === prefix, "TX_CONFLICT");
    record = await publish(c, custody, record, ["commit", 0]);
    await finish(c, custody, record);
    return { status: "applied" };
  });
}

async function interrupted(c, owner) {
  if (!owner) await noGuard(c);
  const custody = await load(c);
  const record = await decodeTransition(c, custody.r);
  // Even a failed apply in this same isolate must have a dead process owner.
  try {
    process.kill(record.j.pid, 0);
  } catch (error) {
    check(error.code === "ESRCH", "TX_BUSY");
    return inspectInterrupted(c, custody, record, owner);
  }
  check(false, "TX_BUSY");
}
async function inspectInterrupted(c, custody, record, owner) {
  check(!record.decision || record.decision[0] === "commit", "TX_MANUAL");
  const marks = await verifyOwner(c, custody, record, owner);
  const { prefix, cleanup, evidence } = await inspectPrefix(c, record);
  const action = record.decision ? "cleanup" : prefix ? "rollback" : "discard";
  // Ignore only our authenticated fresh claim when comparing the preview.
  marks.delete("recovery");
  const stateDigest = hash(
    canonical([
      c.binding,
      custody.original,
      [...marks],
      fingerprint(record.s),
      hash(record.bytes),
      action,
      prefix,
      [...cleanup.keys()],
      evidence,
    ]),
  );
  await verifyOwner(c, custody, record, owner);
  return { record, custody, prefix, action, stateDigest };
}

export function previewRecovery(root) {
  return redact(async () => {
    const { action, stateDigest } = await interrupted(await sandbox(root));
    return Object.freeze({ action, stateDigest });
  });
}

export function recover(root, preview, consent) {
  return redact(async () => {
    const c = await sandbox(root);
    await noGuard(c);
    const { action, stateDigest } = row(preview, "action", "stateDigest");
    check(consent === true && digest(stateDigest));
    const match = (state) =>
      check(
        state.action === action && state.stateDigest === stateDigest,
        "TX_CONFLICT",
      );
    const prior = await interrupted(c);
    match(prior);
    const stat = await exclusiveDirectory(c, guard(prior.custody.r.id));
    const owner = { stat, pin: [fingerprint(stat), action, stateDigest] };
    await assertOriginal(c, prior.custody);
    await mark(prior.custody, "recovery", owner.pin);
    // No finally-release. Any failure or cut from here leaves a manual guard.
    const current = await interrupted(c, owner);
    match(current);
    const { custody, prefix } = current;
    let { record } = current;
    if (action === "rollback") {
      const indexes = record.j.entries
        .flatMap((e, i) => (changed(e) ? [i] : []))
        .slice(0, prefix);
      for (const i of indexes.reverse()) {
        await verifyOwner(c, custody, record, owner);
        await mutate(c, record, i, true);
      }
      await inspectPrefix(c, record, prefix);
      record = await publish(c, custody, record, ["rollback", prefix], owner);
    }
    await finish(c, custody, record, owner);
    return { action };
  });
}
