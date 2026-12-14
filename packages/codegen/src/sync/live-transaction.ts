import {
  inspectRevision,
  type EffectiveConfigOptions,
} from "@frontspan/core/config";
import {
  prepareSyncApply,
  type SyncPlanEvidence,
} from "@frontspan/core/sync-transaction";
import { sha256 } from "../internal/digest.mjs";
import { canonicalJson } from "../plan/canonical.js";
import { verifyReplayedOwnershipTransition } from "./ownership-preflight.js";
import {
  capturePair,
  consistent,
  current,
  type PreviewOfflineSyncInput,
  type ReplaySide,
} from "./read.js";
import { regeneratePinned, type Replay } from "./regenerate.js";
import { previewReplayedTransition } from "./transition.js";

export {
  applySyncPlan as applyReviewedSync,
  previewSyncRecovery as previewReviewedSyncRecovery,
  applySyncRecovery as applyReviewedSyncRecovery,
} from "@frontspan/core/sync-transaction";

type CapturedSides = Readonly<{ baseline: ReplaySide; next: ReplaySide }>;
type ReplayedSides = Readonly<{ baseline: Replay; next: Replay }>;

function reviewedEvidence(
  baseConfigRevision: string,
  approvedPlanDigest: string,
  { baseline, next }: ReplayedSides,
): SyncPlanEvidence {
  const preview = previewReplayedTransition(baseConfigRevision, baseline, next);
  if (!("plan" in preview) || preview.planDigest !== approvedPlanDigest)
    throw new Error("Invalid or stale reviewed Sync plan");

  const ownership = verifyReplayedOwnershipTransition({ baseline, next });
  if (!ownership.ok) throw new Error("Invalid Sync ownership evidence");

  const { plan } = preview;
  const { generatedRoot, lock, artifacts } = plan;
  const { transition, nextBytes } = ownership.value;
  if (
    canonicalJson({ generatedRoot, lock, artifacts }) !==
      canonicalJson(transition) ||
    sha256(nextBytes.baseline) !== lock.nextDigest ||
    Object.keys(nextBytes.artifacts).length !==
      artifacts.filter(({ next }) => next !== null).length ||
    artifacts.some(
      ({ path, next }) =>
        next !== null &&
        (!Object.hasOwn(nextBytes.artifacts, path) ||
          sha256(nextBytes.artifacts[path]) !== next.digest),
    )
  )
    throw new Error("Sync ownership evidence does not match the reviewed plan");

  return {
    planText: canonicalJson(plan),
    nextLockText: nextBytes.baseline,
    nextArtifacts: nextBytes.artifacts,
  };
}

/** Prepare only. The trusted caller reopens both exact roles and verifies authority on every capture. */
export function prepareReviewedSync(
  projectRoot: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  capture: () => CapturedSides | Promise<CapturedSides>,
): ReturnType<typeof prepareSyncApply> {
  return prepareWithReplay(
    projectRoot,
    options,
    approvedPlanDigest,
    async () => {
      const captured = capture();
      const { baseline, next } = "then" in captured ? await captured : captured;
      const old = regeneratePinned(
        baseline.lockBytes,
        baseline.snapshots,
        baseline.settings,
      );
      const candidate = regeneratePinned(
        next.lockBytes,
        next.snapshots,
        next.settings,
      );
      if (!old.ok || !candidate.ok)
        throw new Error("Invalid reviewed Sync replay");
      return { baseline: old.value, next: candidate.value };
    },
  );
}

/** Compose #86 role checks with replay inside each fresh Core capture. */
export function prepareRoleBoundSync(
  projectRoot: string,
  input: PreviewOfflineSyncInput,
  approvedPlanDigest: string,
  revalidateIntent: () => Promise<void>,
): ReturnType<typeof prepareSyncApply> {
  return prepareWithReplay(
    projectRoot,
    input.options,
    approvedPlanDigest,
    async () => {
      await revalidateIntent();
      const project = await current({ ...input, root: projectRoot });
      if (!project) throw new Error("Cannot revalidate project");
      const sides = await capturePair(input, project);
      if (!sides || !(await consistent(project, input)))
        throw new Error("Cannot revalidate prior Sync intent");
      return sides;
    },
  );
}

function prepareWithReplay(
  projectRoot: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  replay: () => Promise<ReplayedSides>,
): ReturnType<typeof prepareSyncApply> {
  return prepareSyncApply(
    projectRoot,
    options,
    approvedPlanDigest,
    async () => {
      const revision = await inspectRevision(projectRoot, options);
      if (!revision.ok) throw new Error("Cannot inspect the Sync revision");
      // Core invokes this again under its writer lock. Only newly captured
      // evidence and the original approved digest are used in either turn.
      return reviewedEvidence(
        revision.revision,
        approvedPlanDigest,
        await replay(),
      );
    },
  );
}
