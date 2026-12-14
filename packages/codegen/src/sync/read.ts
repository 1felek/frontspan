import {
  inspectRevision,
  loadConfig,
  loadEffectiveConfig,
  type EffectiveConfigOptions,
  type EffectiveConfigResult,
  type LoadedConfig,
} from "@frontspan/core/config";
import { sha256 } from "../internal/digest.mjs";
import { canonicalJson } from "../plan/canonical.js";
import { baselineLockPath, snapshotPath } from "./baseline-lock.js";
import type { Change, Severity } from "./diff.js";
import { openSyncObservation } from "./local-observation.mjs";
import { preflightReplayedOwnershipTransition } from "./ownership-preflight.js";
import {
  regeneratePinned,
  type Replay,
  type ReplaySettings,
} from "./regenerate.js";
import { byteDigest } from "./snapshot-bytes.mjs";
import { previewReplayedTransition } from "./transition.js";

export type { ReplaySettings } from "./regenerate.js";

export type ReplaySide = Readonly<{
  lockBytes: Uint8Array;
  snapshots: ReadonlyMap<string, Uint8Array>;
  settings: ReplaySettings;
}>;

export type CheckOfflineSyncInput = Readonly<{
  root: string;
  options: EffectiveConfigOptions;
  // Independently provisioned offline evidence, not inferred from lookup hashes.
  captureBaseline: () => ReplaySide | Promise<ReplaySide>;
}>;
export type PreviewOfflineSyncInput = CheckOfflineSyncInput &
  Readonly<{ captureCandidate: () => ReplaySide | Promise<ReplaySide> }>;

type CheckFailure = "invalid-baseline" | "ownership-conflict" | "stale";
type PreviewFailure = CheckFailure | "invalid-transition";
type Failure<Reason extends PreviewFailure> = Readonly<{
  ok: false;
  reason: Reason;
}>;

export type CheckOfflineSyncResult =
  | Readonly<{ ok: true; status: "clean"; lockDigest: string }>
  | Failure<CheckFailure>;

export type PreviewOfflineSyncResult =
  | Readonly<{
      ok: true;
      status: "preview";
      classification: Severity;
      planDigest: string;
      changes: readonly Change[];
      impact: Readonly<{
        endpoints: readonly string[];
        artifacts: readonly string[];
      }>;
    }>
  | Failure<PreviewFailure>;

const failed = <Reason extends PreviewFailure>(
  reason: Reason,
): Failure<Reason> => ({ ok: false, reason });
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

type Reader = Awaited<ReturnType<typeof openSyncObservation>>;
type Current = Readonly<{
  reader: Reader;
  revision: string;
  config: LoadedConfig;
  pins: ReturnType<typeof offlineReplayPins>;
}>;

export async function current(
  input: CheckOfflineSyncInput,
): Promise<Current | undefined> {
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

async function captureReplay(
  supplied: ReplaySide | Promise<ReplaySide>,
  project: Current,
): Promise<Replay | undefined> {
  // Replay a synchronous result before yielding, and an async result as soon
  // as it resolves. No provider-owned data survives into filesystem reads.
  const side = "then" in supplied ? await supplied : supplied;
  const { config, pins } = project;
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
    const { id, resourceId, source, name, domain, execution, response, query } =
      value;
    const exposed = selectedIR.endpoints[id];
    if (
      !exposed ||
      exposed.source.resourceId !== resourceId ||
      exposed.source.operationId !==
        JSON.stringify([resourceId, source.method, source.path]) ||
      exposed.id !== id ||
      exposed.name !== name ||
      exposed.domain !== domain ||
      exposed.policyRef !== id ||
      !same(exposed.execution, execution) ||
      !same(exposed.query, query ?? { kind: "none" }) ||
      exposed.responseKind !== response.kind ||
      !same(
        exposed.responseMapping ?? {},
        "mapping" in response ? (response.mapping ?? {}) : {},
      )
    )
      return;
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

export async function consistent(
  project: Current,
  input: CheckOfflineSyncInput,
) {
  await project.reader.sameProject();
  const latest = await inspectRevision(project.reader.root, input.options);
  return latest.ok && latest.revision === project.revision;
}

/** Check only the existing offline baseline. Does not request a candidate. */
export async function checkOfflineSync(
  input: CheckOfflineSyncInput,
): Promise<CheckOfflineSyncResult> {
  try {
    const project = await current(input);
    if (!project) return failed("invalid-baseline");
    const verified = await captureReplay(input.captureBaseline(), project);
    if (!verified || !(await observesRole(verified, project, "baseline")))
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

export async function capturePair(
  input: PreviewOfflineSyncInput,
  project: Current,
) {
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
export async function previewWithProject(
  input: PreviewOfflineSyncInput,
): Promise<
  | (Extract<PreviewOfflineSyncResult, { ok: true }> & { reader: Reader })
  | Failure<PreviewFailure>
> {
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

export async function previewOfflineSync(
  input: PreviewOfflineSyncInput,
): Promise<PreviewOfflineSyncResult> {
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
