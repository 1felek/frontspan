import type { EndpointConfig } from "@frontspan/core";
import {
  loadConfig,
  loadEffectiveConfig,
  type EffectiveConfigOptions,
  type EffectiveConfigResult,
  type LoadedConfig,
} from "@frontspan/core/config";
import { inspectRevision } from "@frontspan/core/config-writer";
import { sha256 } from "../internal/digest.mjs";
import { canonicalJson } from "../plan/canonical.js";
import { matchesAuthoredEndpoint } from "./authored-selection.js";
import { baselineLockPath, snapshotPath } from "./baseline-lock.js";
import {
  applyReviewedSync,
  applyReviewedSyncRecovery,
  prepareReplayedSync,
  previewReviewedSyncRecovery,
  type ReplaySide,
} from "./live-transaction.js";
import { openSyncObservation } from "./local-observation.mjs";
import { preflightReplayedOwnershipTransition } from "./ownership-preflight.js";
import { consumeCapture, regeneratePinned, type Replay } from "./regenerate.js";
import { byteDigest } from "./snapshot-bytes.mjs";
import { previewReplayedTransition } from "./transition.js";

export {
  previewReviewedSyncRecovery as previewOfflineRecovery,
  applyReviewedSyncRecovery as applyOfflineRecovery,
};

type Receipt = Parameters<typeof applyReviewedSync>[1];
const preparedHere = new WeakSet<Receipt>();
type Preview = Extract<
  ReturnType<typeof previewReplayedTransition>,
  { plan: unknown }
>;
type Failure =
  | "invalid-baseline"
  | "invalid-transition"
  | "ownership-conflict"
  | "stale"
  | "authorization-unavailable"
  | "not-authorized";
type Inputs = Readonly<{
  root: string;
  options: EffectiveConfigOptions;
  // Independently authorized offline sources, not inferred from lookup hashes.
  captureBaseline: () => ReplaySide | Promise<ReplaySide>;
}>;
type BaselineCheckInputs = Inputs &
  Readonly<{
    // Optional fixed scope for a private embedding, not an authority source.
    expectedSelection?: Pick<EndpointConfig, "id" | "resourceId" | "source">;
  }>;
type PairInputs = Inputs &
  Readonly<{ captureCandidate: () => ReplaySide | Promise<ReplaySide> }>;
type Intent = "compatible" | "reviewed";
type ApprovalRequest = Readonly<{
  projectRoot: string;
  intent: Intent;
  classification: Preview["classification"];
  planDigest: string;
}>;
type ApprovalEvidence = Readonly<{
  compatibleOptIn?: boolean;
  priorPlanApproved?: boolean;
  gitReviewVerified?: boolean;
}>;
// Only a trusted embedding may provide this in-memory source. It is not read
// from project files, a flag, a plan digest, or authored policy.
type VerifyAuthority = (
  request: ApprovalRequest,
) => ApprovalEvidence | undefined | Promise<ApprovalEvidence | undefined>;
const failed = (reason: Failure) => ({ ok: false as const, reason });
const digest = /^sha256:[a-f0-9]{64}$/u;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

type Effective = Extract<EffectiveConfigResult, { ok: true }>["config"];

/** Private provisioning projection; inputs must already have passed Core validation. */
export function offlineReplayPins(
  config: LoadedConfig,
  effective: Effective,
  options: EffectiveConfigOptions,
) {
  const presets = (config.root.value.presets ?? []).map(
    ({ package: name, version }) => {
      const pin = options.evidence.find(
        (row) => row.package === name && row.version === version,
      );
      if (!pin) throw new Error("Missing verified preset");
      return { package: name, version, digest: pin.expectedDigest };
    },
  );
  const { profile, policy, endpoints, resources } = effective;
  const policyDigest = sha256(
    canonicalJson({
      kind: "frontspan.sync-policy.v1",
      profile,
      policy,
      endpoints: endpoints.map(
        ({ id, resourceId, executionMode, policies }) => ({
          id,
          resourceId,
          executionMode,
          policies,
        }),
      ),
    }),
  );
  const configDigest = sha256(
    canonicalJson({
      kind: "frontspan.sync-effective-config.v1",
      schemaVersion: config.root.value.schemaVersion,
      paths: config.paths,
      modules: config.root.value.modules ?? {},
      presets,
      resources: config.resources.map(({ value }) => value),
      endpoints: config.endpoints.map(({ value }) => value),
      destinations: resources.map(({ id, upstreamBaseUrl, publicBaseUrl }) => ({
        id,
        upstreamBaseUrl,
        publicBaseUrl,
      })),
      policyDigest,
    }),
  );
  return { configDigest, policyDigest };
}

async function current(input: Inputs) {
  const reader = await openSyncObservation(input.root);
  const revision = await inspectRevision(reader.root, input.options);
  if (!revision.ok) return;
  const authored = await loadConfig(reader.root);
  const effective = await loadEffectiveConfig(reader.root, input.options);
  if (!authored.ok || !effective.ok) return;
  return {
    reader,
    revision: revision.revision,
    config: authored.config,
    pins: offlineReplayPins(authored.config, effective.config, input.options),
  };
}
type Current = NonNullable<Awaited<ReturnType<typeof current>>>;

function captureReplay(
  supplied: ReplaySide | Promise<ReplaySide>,
  project: Current,
) {
  return consumeCapture(supplied, (side) => replayRole(side, project));
}

function replayRole(
  side: ReplaySide,
  { config, pins }: Current,
): Replay | undefined {
  const { generatedRoot, configDigest, policyDigest, toolchain, profile } =
    side.settings;
  if (
    config.paths.generated !== generatedRoot ||
    pins.configDigest !== configDigest ||
    pins.policyDigest !== policyDigest
  )
    return;
  const replay = regeneratePinned(side.lockBytes, side.snapshots, {
    generatedRoot,
    configDigest,
    policyDigest,
    toolchain,
    profile,
  });
  if (!replay.ok) return;
  const { selectedIR } = replay.value;
  // The initial workflow fixes authored selection and runtime policy on both
  // sides. Historical selection/root/toolchain migration is a separate flow.
  if (Object.keys(selectedIR.endpoints).length !== config.endpoints.length)
    return;
  for (const { value } of config.endpoints) {
    if (!matchesAuthoredEndpoint(selectedIR.endpoints[value.id], value)) return;
  }
  return replay.value;
}

async function observesRole(
  { lock, lockDigest }: Replay,
  { config, reader }: Current,
  role: "baseline" | "candidate",
) {
  const allowed = new Set(
    config.resources
      .filter(({ value }) => value.contract.kind === "file")
      .map(({ value }) => value.id),
  );
  for (const [id, { snapshotDigest }] of Object.entries(lock.resources)) {
    const path = snapshotPath(id, snapshotDigest);
    if (path === undefined || !allowed.has(id)) return false;
    const snapshot = await reader.observe(path);
    if (
      snapshot.kind !== "file" ||
      byteDigest(snapshot.bytes) !== snapshotDigest
    )
      return false;
  }
  if (role === "baseline") {
    const observed = await reader.observe(baselineLockPath);
    if (observed.kind !== "file" || byteDigest(observed.bytes) !== lockDigest)
      return false;
  }
  return true;
}

async function consistent(project: Current, input: Inputs) {
  await project.reader.sameProject();
  const latest = await inspectRevision(project.reader.root, input.options);
  return latest.ok && latest.revision === project.revision;
}

/** Check only the existing offline baseline. Does not request a candidate. */
export async function checkOfflineSync(input: BaselineCheckInputs) {
  try {
    const project = await current(input);
    if (!project) return failed("invalid-baseline");
    const verified = await captureReplay(input.captureBaseline(), project);
    if (!verified) return failed("invalid-baseline");
    const expected = input.expectedSelection;
    if (expected) {
      const { endpoints } = project.config;
      const authored = endpoints[0]?.value;
      const selected = verified.selectedIR.endpoints[expected.id];
      if (
        endpoints.length !== 1 ||
        authored?.id !== expected.id ||
        authored.resourceId !== expected.resourceId ||
        authored.source.method !== expected.source.method ||
        authored.source.path !== expected.source.path ||
        Object.keys(verified.selectedIR.endpoints).length !== 1 ||
        selected?.id !== expected.id ||
        selected.source.resourceId !== expected.resourceId ||
        selected.source.operationId !==
          JSON.stringify([
            expected.resourceId,
            expected.source.method,
            expected.source.path,
          ])
      )
        return failed("invalid-baseline");
    }
    if (!(await observesRole(verified, project, "baseline")))
      return failed("invalid-baseline");
    for (const { path, digest } of verified.artifacts) {
      const observation = await project.reader.observe(path);
      if (
        observation.kind !== "file" ||
        byteDigest(observation.bytes) !== digest
      )
        return failed("ownership-conflict");
    }
    if (!(await consistent(project, input))) return failed("stale");
    return {
      ok: true as const,
      status: "clean" as const,
      lockDigest: verified.lockDigest,
    };
  } catch {
    return failed("invalid-baseline");
  }
}

async function capturePair(input: PairInputs, project: Current) {
  const old = await captureReplay(input.captureBaseline(), project);
  const candidate = await captureReplay(input.captureCandidate(), project);
  if (
    !old ||
    !candidate ||
    !same(
      Object.keys(old.lock.resources).sort(),
      Object.keys(candidate.lock.resources).sort(),
    ) ||
    !same(old.context.toolchain, candidate.context.toolchain) ||
    !(await observesRole(old, project, "baseline")) ||
    !(await observesRole(candidate, project, "candidate"))
  )
    return;
  return { baseline: old, next: candidate };
}

/** Default operation: read-only preview with actual ownership preflight, no staging. */
async function previewWithProject(input: PairInputs) {
  try {
    const project = await current(input);
    if (!project) return failed("invalid-baseline");
    const sides = await capturePair(input, project);
    if (!sides) return failed("invalid-transition");
    const preview = previewReplayedTransition(
      project.revision,
      sides.baseline,
      sides.next,
    );
    if (!("plan" in preview)) return failed("invalid-transition");
    const ownership = await preflightReplayedOwnershipTransition(sides, {
      observe: project.reader.observe,
      record() {},
    });
    if (!ownership.ok) return failed("ownership-conflict");
    if (!(await consistent(project, input))) return failed("stale");
    const {
      classification,
      planDigest,
      plan: { changes, impact },
    } = preview;
    return {
      ok: true as const,
      status: "preview" as const,
      classification,
      planDigest,
      changes,
      impact,
      reader: project.reader,
    };
  } catch {
    return failed("invalid-transition");
  }
}

export async function previewOfflineSync(input: PairInputs) {
  const preview = await previewWithProject(input);
  if (!preview.ok) return preview;
  return {
    ok: true as const,
    status: preview.status,
    classification: preview.classification,
    planDigest: preview.planDigest,
    changes: preview.changes,
    impact: preview.impact,
  };
}

async function permitted(
  verify: VerifyAuthority,
  request: ApprovalRequest,
): Promise<boolean> {
  try {
    const evidence = await verify(request);
    return request.intent === "compatible"
      ? evidence?.compatibleOptIn === true
      : evidence?.priorPlanApproved === true &&
          evidence.gitReviewVerified === true;
  } catch {
    return false;
  }
}

/** Preview by default. An apply request is deliberately separate and needs a prior exact digest. */
export const runOfflineSync = previewOfflineSync;

export async function prepareOfflineApply(
  input: PairInputs,
  intent: Intent,
  originalDigest: string,
  verifyAuthority?: VerifyAuthority,
) {
  if (typeof verifyAuthority !== "function")
    return failed("authorization-unavailable");
  if (!digest.test(originalDigest)) return failed("stale");
  const preview = await previewWithProject(input);
  if (!preview.ok) return preview;
  if (preview.planDigest !== originalDigest) return failed("stale");
  const compatible =
    preview.classification === "compatible" ||
    preview.classification === "metadata-only";
  if (intent !== (compatible ? "compatible" : "reviewed"))
    return failed("not-authorized");
  try {
    const request = Object.freeze({
      projectRoot: preview.reader.root,
      intent,
      classification: preview.classification,
      planDigest: originalDigest,
    });
    if (!(await permitted(verifyAuthority, request)))
      return failed("not-authorized");
    await preview.reader.sameProject();
    const result = await prepareReplayedSync(
      request.projectRoot,
      input.options,
      originalDigest,
      async () => {
        // Core invokes this again under the one writer lock. The original
        // approved digest never changes, even if a fresh preview would succeed.
        if (!(await permitted(verifyAuthority, request)))
          throw new Error("Cannot revalidate prior Sync intent");
        await preview.reader.sameProject();
        const project = await current({ ...input, root: request.projectRoot });
        if (!project) throw new Error("Cannot revalidate project");
        const sides = await capturePair(input, project);
        if (!sides || !(await consistent(project, input)))
          throw new Error("Cannot revalidate prior Sync intent");
        return sides;
      },
    );
    if (result.ok) preparedHere.add(result.receipt);
    return result;
  } catch {
    return failed("not-authorized");
  }
}

/** The caller retains the original receipt outside the checkout before invoking apply. */
export async function applyOfflineSync(root: string, receipt: Receipt) {
  if (!preparedHere.delete(receipt)) return failed("not-authorized");
  return applyReviewedSync(root, receipt);
}
