import type { EffectiveConfigOptions } from "@frontspan/core/config";
import { inspectRevision } from "@frontspan/core/config-writer";
import {
  prepareSyncApply,
  type SyncPlanEvidence,
} from "@frontspan/core/sync-transaction";
import { sha256 } from "../internal/digest.mjs";
import { canonicalJson } from "../plan/canonical.js";
import { verifyReplayedOwnershipTransition } from "./ownership-preflight.js";
import {
  consumeCapture,
  type Replay,
  type ReplaySettings,
} from "./regenerate.js";
import {
  previewReplayedTransition,
  replayTransitionSides,
} from "./transition.js";

export {
  applySyncPlan as applyReviewedSync,
  previewSyncRecovery as previewReviewedSyncRecovery,
  applySyncRecovery as applyReviewedSyncRecovery,
} from "@frontspan/core/sync-transaction";

export type ReplaySide = Readonly<{
  lockBytes: Uint8Array;
  snapshots: ReadonlyMap<string, Uint8Array>;
  settings: ReplaySettings;
}>;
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
  return prepareReplayedSync(
    projectRoot,
    options,
    approvedPlanDigest,
    (baseConfigRevision) =>
      consumeCapture(capture(), ({ baseline, next }) => {
        const sides = replayTransitionSides({
          baseConfigRevision,
          old: baseline,
          next,
        });
        if (!sides) throw new Error("Invalid or stale reviewed Sync plan");
        return sides;
      }),
  );
}

/** Build both evidence views from the same fresh replay in each Core capture. */
export function prepareReplayedSync(
  projectRoot: string,
  options: EffectiveConfigOptions,
  approvedPlanDigest: string,
  replay: (
    baseConfigRevision: string,
  ) => ReplayedSides | Promise<ReplayedSides>,
): ReturnType<typeof prepareSyncApply> {
  return prepareSyncApply(
    projectRoot,
    options,
    approvedPlanDigest,
    async () => {
      const current = await inspectRevision(projectRoot, options);
      if (!current.ok) throw new Error("Cannot inspect the Sync revision");

      return reviewedEvidence(
        current.revision,
        approvedPlanDigest,
        await replay(current.revision),
      );
    },
  );
}
