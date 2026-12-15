import { sha256 } from "../internal/digest.mjs";
import { Problems, validateArtifactGraph } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import {
  withinGeneratedRoot,
  type ArtifactPin,
  type BaselineLock,
} from "./baseline-lock.js";
import { compareSync } from "./diff.js";
import {
  regeneratePinned,
  type Replay,
  type ReplaySettings,
} from "./regenerate.js";

type Comparison = Exclude<
  ReturnType<typeof compareSync>,
  { classification: "invalid" }
>;
type Side = Readonly<{
  lockBytes: Uint8Array | undefined;
  snapshots: ReadonlyMap<string, Uint8Array>;
  // Independently trusted effective generation, preset, policy and toolchain evidence.
  settings: ReplaySettings;
}>;
type SyncTransitionV1 = Readonly<{
  kind: "frontspan.sync-plan";
  version: 1;
  baseConfigRevision: string;
  generatedRoot: string;
  generation: Pick<
    ReplaySettings,
    "configDigest" | "policyDigest" | "toolchain"
  > & { generationInputDigest: string };
  candidateSnapshots: readonly Readonly<{
    resourceId: string;
    snapshotDigest: string;
  }>[];
  lock: Readonly<{ oldDigest: string; nextDigest: string }>;
  changes: Comparison["changes"];
  classification: Comparison["classification"];
  impact: Readonly<{
    endpoints: readonly string[];
    artifacts: readonly string[];
  }>;
  artifacts: readonly Readonly<{
    path: string;
    old: ArtifactPin | null;
    next: ArtifactPin | null;
  }>[];
}>;

/** Serialization only; this cannot verify a caller-supplied envelope or grant approval. */
export const syncTransitionDigest = (plan: SyncTransitionV1) =>
  sha256(canonicalJson(plan));
const invalid = () => ({
  classification: "invalid" as const,
  usablePlan: false as const,
});
const paths = (a: BaselineLock, b: BaselineLock) =>
  [
    ...new Set([...Object.keys(a.artifacts), ...Object.keys(b.artifacts)]),
  ].sort();
type TransitionInput = Readonly<{
  // Role-bound current Core pre-state from the trusted caller, not a semantic settings hash.
  baseConfigRevision: string;
  old: Side;
  next: Side;
}>;

/** Validate and detach a captured pair before deriving comparison or ownership. */
export function replayTransitionSides(input: TransitionInput) {
  try {
    const { baseConfigRevision, old, next } = input;
    const generatedRoot = next.settings.generatedRoot;
    if (
      !/^sha256:[a-f0-9]{64}$/u.test(baseConfigRevision) ||
      old.settings.generatedRoot !== generatedRoot
    )
      return;
    const a = regeneratePinned(old.lockBytes, old.snapshots, old.settings);
    const b = regeneratePinned(next.lockBytes, next.snapshots, next.settings);
    if (a.ok && b.ok)
      return { baseConfigRevision, baseline: a.value, next: b.value };
  } catch {
    return;
  }
}

/** Build a preview from two exact replay-verified sides. No file observations, writes or authority. */
export function previewSyncTransition(input: TransitionInput) {
  const sides = replayTransitionSides(input);
  return sides
    ? previewReplayedTransition(
        sides.baseConfigRevision,
        sides.baseline,
        sides.next,
      )
    : invalid();
}

/** Compare verified data from this capture, without replaying either side. */
export function previewReplayedTransition(
  baseConfigRevision: string,
  before: Replay,
  after: Replay,
) {
  try {
    const { generatedRoot, configDigest, policyDigest, toolchain } =
      after.context;
    if (
      !/^sha256:[a-f0-9]{64}$/u.test(baseConfigRevision) ||
      before.context.generatedRoot !== generatedRoot
    )
      return invalid();
    const problems = new Problems();
    const artifacts = paths(before.lock, after.lock).map((path) => ({
      path,
      old: Object.hasOwn(before.lock.artifacts, path)
        ? before.lock.artifacts[path]
        : null,
      next: Object.hasOwn(after.lock.artifacts, path)
        ? after.lock.artifacts[path]
        : null,
    }));
    if (artifacts.some(({ path }) => !withinGeneratedRoot(path, generatedRoot)))
      return invalid();
    validateArtifactGraph(
      artifacts.map(({ path, old, next }) => ({
        path,
        ...(next ?? old)!,
        dependencies: [],
      })),
      problems,
    );
    if (problems.any) return invalid();
    const comparison = compareSync(
      {
        ok: true,
        diagnostics: [],
        value: {
          ...before,
          contextDigest: sha256(canonicalJson(before.context)),
        },
      },
      {
        ok: true,
        diagnostics: [],
        value: {
          ...after,
          contextDigest: sha256(canonicalJson(after.context)),
        },
      },
    );
    if (comparison.classification === "invalid") return comparison;
    const plan: SyncTransitionV1 = {
      kind: "frontspan.sync-plan",
      version: 1,
      baseConfigRevision,
      generatedRoot,
      generation: {
        configDigest,
        policyDigest,
        toolchain: { ...toolchain },
        generationInputDigest: after.lock.generationInputDigest,
      },
      candidateSnapshots: Object.keys(after.lock.resources)
        .sort()
        .map((resourceId) => ({
          resourceId,
          snapshotDigest: after.lock.resources[resourceId].snapshotDigest,
        })),
      lock: { oldDigest: before.lockDigest, nextDigest: after.lockDigest },
      changes: comparison.changes,
      classification: comparison.classification,
      impact: {
        endpoints: comparison.impactedEndpoints,
        artifacts: comparison.impactedArtifacts,
      },
      artifacts,
    };
    return {
      classification: plan.classification,
      plan,
      planDigest: syncTransitionDigest(plan),
      artifactDeltas: comparison.artifacts,
    };
  } catch {
    return invalid();
  }
}
