import { captureSyncConfig, syncConfigOptions } from "./config-plan.js";
import type { EffectiveConfigOptions } from "./config-service.js";
import {
  openProject,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  pathsOverlap,
  sha256Digest,
  encodeUtf8,
  decodeUtf8,
} from "./config-io.mjs";
import type { Json } from "./ir-types.js";
import {
  applySyncTransaction,
  prepareSyncTransaction,
  previewSyncTransactionRecovery,
  recoverSyncTransaction,
} from "./sync-journal.mjs";

import {
  canonical,
  exact,
  fold,
  hash,
  list,
  map,
  ordered,
  parseLock,
  projectPath,
  refusal,
  requireEvidence,
  row,
  sha,
  snapshotEvidence,
  text,
  type Row,
  type SyncRefusal,
} from "./generation-evidence.js";

const baseline = "frontspan/frontspan.lock.json";
const store = "frontspan/contracts/.snapshots";
const severity = ["metadata-only", "compatible", "review-required", "breaking"];
type Capture = Awaited<ReturnType<typeof captureSyncConfig>>;

export type SyncApplyReceipt = Awaited<
  ReturnType<typeof prepareSyncTransaction>
>;
export type SyncPlanEvidence = Readonly<{
  planText: string;
  nextLockText: string;
  nextArtifacts: Readonly<Record<string, string>>;
}>;
type SyncRecoveryAction = "rollback" | "discard" | "cleanup";
type Recapture = () => SyncPlanEvidence | Promise<SyncPlanEvidence>;

async function verifiedSnapshots(
  current: Capture,
  resources: Row,
  lockBytes: number,
) {
  const pins: Row[] = [];
  const reader = await openProject(current.project.root);
  requireEvidence(reader.identity === current.project.identity);
  let total = current.authoredBytes + lockBytes;
  requireEvidence(total <= MAX_TOTAL_BYTES);
  for (const resourceId of Object.keys(resources).sort()) {
    const snapshotDigest = text(map(resources[resourceId]).snapshotDigest, sha);
    const file = `${store}/${resourceId}/${snapshotDigest.slice(7)}.json`;
    const bytes = await reader.readBytes(file, true);
    total += bytes.length;
    requireEvidence(
      total <= MAX_TOTAL_BYTES && sha256Digest(bytes) === snapshotDigest,
    );
    pins.push({ resourceId, snapshotDigest });
  }
  return pins;
}
function sameData(a: Json, b: Json) {
  return canonical(a) === canonical(b);
}
function records(plan: Row) {
  const changes = list(plan.changes);
  let strongest = 0;
  const ids = changes.map((value) => {
    const change = row(value, "id", "boundary", "kind", "severity");
    requireEvidence(
      ["source", "exposed", "public", "artifact", "context"].includes(
        text(change.boundary),
      ),
    );
    text(change.kind, /^[a-z][a-z0-9-]{0,63}$/u);
    const rank = severity.indexOf(text(change.severity));
    requireEvidence(rank >= 0);
    strongest = Math.max(strongest, rank);
    return text(change.id, sha);
  });
  ordered(ids);
  requireEvidence(severity[strongest] === plan.classification);
  const impact = row(plan.impact, "endpoints", "artifacts");
  ordered(
    list(impact.endpoints).map((value) =>
      text(value, /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/u),
    ),
  );
  ordered(list(impact.artifacts).map(projectPath));
}
async function admit(
  current: Capture,
  expected: string,
  evidence: ReturnType<typeof snapshotEvidence>,
  options: EffectiveConfigOptions,
) {
  const plan = row(
    exact(evidence.planText, false, 2 * MAX_FILE_BYTES),
    "kind",
    "version",
    "baseConfigRevision",
    "generatedRoot",
    "lock",
    "candidateSnapshots",
    "generation",
    "classification",
    "changes",
    "impact",
    "artifacts",
  );
  requireEvidence(
    hash(evidence.planText) === expected &&
      plan.kind === "frontspan.sync-plan" &&
      plan.version === 1 &&
      plan.baseConfigRevision === current.revision,
  );
  const root = projectPath(plan.generatedRoot);
  const { paths, resources } = current.config;
  requireEvidence(
    root === paths.generated &&
      ![
        "frontspan.config.json",
        baseline,
        "frontspan/contracts",
        "frontspan/modules",
        "frontspan/resources",
        "frontspan/endpoints",
        "frontspan/environments",
        paths.resources,
        paths.endpoints,
        paths.environments,
        ...options.evidence.map(({ packageDirectory }) => packageDirectory),
        ...resources.flatMap(({ value }) =>
          value.contract.kind === "file" ? [value.contract.path] : [],
        ),
      ].some((path) => pathsOverlap(root, path)),
  );
  records(plan);
  const pair = row(plan.lock, "oldDigest", "nextDigest");
  const reader = await openProject(current.project.root);
  requireEvidence(reader.identity === current.project.identity);
  const oldBytes = await reader.readBytes(baseline, true);
  const next = parseLock(evidence.nextLockText, current, true);
  const nextBytes = encodeUtf8(evidence.nextLockText);
  requireEvidence(
    sha256Digest(oldBytes) === text(pair.oldDigest, sha) &&
      sha256Digest(nextBytes) === text(pair.nextDigest, sha),
  );
  const old = parseLock(decodeUtf8(oldBytes), current, false);
  const generation = row(
    plan.generation,
    "configDigest",
    "generationInputDigest",
    "policyDigest",
    "toolchain",
  );
  text(generation.configDigest, sha);
  requireEvidence(
    generation.generationInputDigest === next.data.generationInputDigest &&
      generation.policyDigest === next.data.policyDigest &&
      sameData(generation.toolchain, next.data.toolchain),
  );
  // Policy/toolchain changes use a separate reviewed migration, not this writer.
  requireEvidence(
    old.data.policyDigest === next.data.policyDigest &&
      sameData(old.data.toolchain, next.data.toolchain),
  );
  requireEvidence(
    sameData(
      plan.candidateSnapshots,
      await verifiedSnapshots(current, next.resources, nextBytes.length),
    ),
  );
  const pathsUnion = [
    ...new Set([...Object.keys(old.artifacts), ...Object.keys(next.artifacts)]),
  ].sort();
  const keys = new Set(pathsUnion.map(fold));
  requireEvidence(
    pathsUnion.length < 1024 &&
      keys.size === pathsUnion.length &&
      evidence.nextArtifacts.size === Object.keys(next.artifacts).length,
  );
  const rows = list(plan.artifacts);
  requireEvidence(rows.length === pathsUnion.length);
  const entries = pathsUnion.map((file, i) => {
    const data = row(rows[i], "path", "old", "next");
    requireEvidence(
      projectPath(file).startsWith(`${root}/`) &&
        file.endsWith(".ts") &&
        data.path === file,
    );
    const key = fold(file);
    for (
      let slash = key.indexOf("/");
      slash !== -1;
      slash = key.indexOf("/", slash + 1)
    )
      requireEvidence(!keys.has(key.slice(0, slash)));
    const before = old.artifacts[file] ?? null,
      after = next.artifacts[file] ?? null;
    requireEvidence(sameData(data.old, before) && sameData(data.next, after));
    const content = evidence.nextArtifacts.get(file);
    requireEvidence(
      after === null
        ? content === undefined
        : content !== undefined && hash(content) === map(after).digest,
    );
    return {
      file,
      beforeDigest: before === null ? null : text(map(before).digest, sha),
      after: content ?? null,
    };
  });
  entries.push({
    file: baseline,
    beforeDigest: text(pair.oldDigest, sha),
    after: evidence.nextLockText,
  });
  return {
    entries,
    next: next.resources,
    nextDigest: pair.nextDigest,
    snapshotPins: plan.candidateSnapshots,
    nextLockSize: nextBytes.length,
  };
}

/** The caller is the trusted Sync orchestrator, not a source of path authority. */
export async function prepareSyncApply(
  projectRoot: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  recapture: Recapture,
) {
  try {
    text(approvedPlanDigest, sha);
    requireEvidence(typeof recapture === "function");
    const opts = syncConfigOptions(options);
    const evidence = snapshotEvidence(await recapture());
    const current = await captureSyncConfig(projectRoot, opts);
    const prepared = await admit(current, approvedPlanDigest, evidence, opts);
    const verify = async (before: boolean) => {
      const live = await captureSyncConfig(projectRoot, opts);
      const pins = await verifiedSnapshots(
        live,
        prepared.next,
        prepared.nextLockSize,
      );
      const reader = await openProject(live.project.root);
      requireEvidence(reader.identity === live.project.identity);
      return (
        live.authoredRevision === current.authoredRevision &&
        sameData(pins, prepared.snapshotPins) &&
        (before
          ? live.revision === current.revision
          : sha256Digest(await reader.readBytes(baseline, true)) ===
            prepared.nextDigest)
      );
    };
    const receipt = await prepareSyncTransaction(
      projectRoot,
      prepared.entries,
      async () => {
        const repeated = snapshotEvidence(await recapture());
        const live = await captureSyncConfig(projectRoot, opts);
        const next = await admit(live, approvedPlanDigest, repeated, opts);
        return (
          live.revision === current.revision &&
          repeated.planText === evidence.planText &&
          sameData(next.entries, prepared.entries)
        );
      },
      () => verify(false),
      () => verify(true),
    );
    return { ok: true as const, receipt };
  } catch (error) {
    return refusal(error);
  }
}

export async function applySyncPlan(
  projectRoot: string,
  receipt: SyncApplyReceipt,
) {
  try {
    return {
      ok: true as const,
      ...(await applySyncTransaction(projectRoot, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

export async function previewSyncRecovery(
  projectRoot: string,
  receipt: SyncApplyReceipt,
): Promise<
  | SyncRefusal
  | Readonly<{ ok: true; action: SyncRecoveryAction; stateDigest: string }>
> {
  try {
    return {
      ok: true as const,
      ...(await previewSyncTransactionRecovery(projectRoot, receipt)),
    };
  } catch (error) {
    return refusal(error);
  }
}

export async function applySyncRecovery(
  projectRoot: string,
  receipt: SyncApplyReceipt,
  expectedStateDigest: string,
): Promise<SyncRefusal | Readonly<{ ok: true; action: SyncRecoveryAction }>> {
  try {
    return {
      ok: true as const,
      ...(await recoverSyncTransaction(
        projectRoot,
        receipt,
        expectedStateDigest,
      )),
    };
  } catch (error) {
    return refusal(error);
  }
}
