import type { ContractIR } from "@frontspan/core";
import { finalizeArtifacts } from "../artifacts/index.js";
import type {
  Artifact,
  GenerationInput,
  Outcome,
  ResolvedPlan,
} from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import { Problems } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { planGeneration } from "../plan/index.js";
import { renderQueryGeneration, type QuerySelection } from "../query/index.js";
import {
  renderSchemaGeneration,
  renderValidatedServiceGeneration,
} from "../schemas/generate.js";
import type { DirectServiceAuthority } from "../services/admission.js";
import { renderServiceGeneration } from "../services/generate.js";
import { emitTypeArtifacts } from "../types/index.js";
import {
  artifactPin,
  parseBaselineLock,
  withinGeneratedRoot,
  type BaselineLock,
} from "./baseline-lock.js";
import { byteDigest, snapshotUtf8 } from "./snapshot-bytes.mjs";
import { verifySnapshot, type VerifiedSnapshot } from "./snapshot.js";

type GenerationProfile =
  | Readonly<{ mode: "types" | "schemas" }>
  | Readonly<{
      mode: "services" | "validated-services";
      endpointIds: readonly string[];
      authority: DirectServiceAuthority;
    }>
  | Readonly<{
      mode: "query";
      selections: readonly QuerySelection[];
      authority: DirectServiceAuthority;
    }>;

/** Current trusted evidence; never bootstrap settings or admission from saved pins. */
export type ReplaySettings = Readonly<{
  generatedRoot: string;
  toolchain: BaselineLock["toolchain"];
  policyDigest: string;
  // Fingerprint of validated generation settings, including exact active presets and version.
  configDigest: string;
  profile: GenerationProfile;
}>;

function isPendingCapture<T extends object>(
  result: T | Promise<T>,
): result is Promise<T> {
  return "then" in result && typeof result.then === "function";
}

export function consumeCapture<T extends object, R>(
  result: T | Promise<T>,
  consume: (value: T) => R,
): R | Promise<R> {
  // Awaiting a foreign or subclassed promise can defer registering a reaction.
  // Consume the evidence on the source promise, before awaiting the replay.
  return isPendingCapture(result) ? result.then(consume) : consume(result);
}

type Rendered = { plan: ResolvedPlan; artifacts: readonly Artifact[] };
export type Replay = Readonly<
  Rendered & {
    lock: BaselineLock;
    lockDigest: string;
    lockText: string;
    context: Readonly<
      Pick<
        ReplaySettings,
        "generatedRoot" | "configDigest" | "policyDigest" | "toolchain"
      >
    >;
    snapshots: Readonly<Record<string, VerifiedSnapshot>>;
    selectedIR: ContractIR;
  }
>;
const maxLockBytes = 256 * 1024;
const maxSnapshotSetBytes = 8 * 1024 * 1024;
const sha = /^sha256:[a-f0-9]{64}$/u;
const equal = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);

const errors = {
  SYNC_LOCK_MISSING: "The pinned baseline lock is missing.",
  SYNC_LOCK_INVALID: "Expected exact canonical v1 lock bytes.",
  SYNC_TOOLCHAIN_MISMATCH:
    "The current toolchain does not match the pinned baseline.",
  SYNC_POLICY_MISMATCH:
    "The current effective policy does not match the pinned baseline.",
  SYNC_SNAPSHOT_SET_MISMATCH:
    "The supplied snapshot set does not match the pinned resources or byte budget.",
  SYNC_EXPOSED_MISMATCH:
    "The reconstructed selected endpoints do not match the pinned baseline.",
  SYNC_GENERATION_INPUT_MISMATCH:
    "The generation inputs do not match the pinned baseline.",
  SYNC_GENERATION_INVALID:
    "The verified inputs do not admit the requested generation profile.",
  SYNC_ARTIFACT_PIN_MISMATCH:
    "The regenerated artifact manifest does not match the pinned baseline.",
  SYNC_ARTIFACT_MISSING: "A pinned artifact byte observation is missing.",
  SYNC_ARTIFACT_BYTES_MISMATCH:
    "Observed artifact bytes do not match a pinned artifact.",
} as const;

function failed(code: keyof typeof errors): Outcome<never> {
  const problems = new Problems();
  problems.report(code, errors[code]);
  return problems.failure();
}

/** Digest of exact replay-relevant config and the existing resolved planner evidence, not a grant. */
export function generationInputDigest(
  input: Pick<
    ReplaySettings,
    "configDigest" | "policyDigest" | "toolchain" | "generatedRoot"
  >,
  plan: ResolvedPlan,
) {
  const { configDigest, policyDigest, toolchain, generatedRoot } = input;
  return sha256(
    canonicalJson({
      version: 1,
      configDigest,
      policyDigest,
      toolchain,
      generatedRoot,
      planInputDigest: plan.inputDigest,
    }),
  );
}

function render(
  input: GenerationInput,
  profile: GenerationProfile,
): Outcome<Rendered> {
  if (profile.mode === "query")
    return renderQueryGeneration(input, profile.selections, profile.authority);
  if (profile.mode === "services")
    return renderServiceGeneration(
      input,
      profile.endpointIds,
      profile.authority,
    );
  if (profile.mode === "validated-services")
    return renderValidatedServiceGeneration(
      input,
      profile.endpointIds,
      profile.authority,
    );
  if (profile.mode === "schemas") return renderSchemaGeneration(input);
  if (profile.mode !== "types") return failed("SYNC_GENERATION_INVALID");
  return renderTypes(input);
}

export function renderTypes(input: GenerationInput): Outcome<Rendered> {
  const planned = planGeneration(input);
  if (!planned.ok) return planned;
  const plan = planned.value;
  const emitted = emitTypeArtifacts(input, plan);
  if (!emitted.ok) return emitted;
  const artifacts = finalizeArtifacts(plan, emitted.value);
  return artifacts.ok
    ? { ...artifacts, value: { plan, artifacts: artifacts.value } }
    : artifacts;
}

/** Offline only: the caller supplies approved exact bytes and current validated configuration evidence. */
export function regeneratePinned(
  lockBytes: Uint8Array | undefined,
  snapshotBytes: ReadonlyMap<string, Uint8Array>,
  settings: ReplaySettings,
): Outcome<Replay> {
  if (lockBytes === undefined) return failed("SYNC_LOCK_MISSING");
  if (lockBytes.byteLength > maxLockBytes) return failed("SYNC_LOCK_INVALID");
  let lockText: string;
  let parsed: ReturnType<typeof parseBaselineLock>;
  try {
    lockText = snapshotUtf8(new Uint8Array(lockBytes));
    parsed = parseBaselineLock(lockText);
  } catch {
    return failed("SYNC_LOCK_INVALID");
  }
  if (!parsed.ok) return parsed;
  const { lock, digest: lockDigest } = parsed.value;
  const { generatedRoot, configDigest, policyDigest, profile, toolchain } =
    settings;
  const authority = "authority" in profile ? profile.authority : undefined;
  if (!equal(lock.toolchain, toolchain))
    return failed("SYNC_TOOLCHAIN_MISMATCH");
  // Retain only detached context and exact immutable text for later consumers.
  const context = Object.freeze({
    generatedRoot,
    configDigest,
    policyDigest,
    toolchain: Object.freeze({ ...lock.toolchain }),
  });
  if (
    policyDigest !== lock.policyDigest ||
    (authority !== undefined && authority.policyDigest !== policyDigest)
  )
    return failed("SYNC_POLICY_MISMATCH");
  if (!sha.test(configDigest)) return failed("SYNC_GENERATION_INPUT_MISMATCH");
  if (
    Object.keys(lock.artifacts).some(
      (path) => !withinGeneratedRoot(path, generatedRoot),
    )
  )
    return failed("SYNC_ARTIFACT_PIN_MISMATCH");

  const snapshots = new Map<string, VerifiedSnapshot>();
  const endpointPins = new Map<string, BaselineLock["endpoints"][string]>();
  const endpoints = new Map<string, ContractIR["endpoints"][string]>();
  const schemas = new Map<string, ContractIR["schemas"][string]>();
  const sources = new Map<string, ContractIR["sources"][string]>();
  let snapshotSize = 0;
  for (const [resource, expected] of Object.entries(lock.resources)) {
    const bytes = snapshotBytes.get(resource);
    snapshotSize += bytes?.byteLength ?? 0;
    if (snapshotSize > maxSnapshotSetBytes)
      return failed("SYNC_SNAPSHOT_SET_MISMATCH");
    const verified = verifySnapshot(resource, bytes, expected);
    if (!verified.ok) return verified;
    const { selectedIR, endpointPins: pins, snapshot } = verified.value;
    snapshots.set(resource, verified.value);
    if (selectedIR.sources[resource])
      sources.set(resource, selectedIR.sources[resource]);
    for (const [id, schema] of Object.entries(selectedIR.schemas))
      schemas.set(id, schema);
    for (const [id, endpoint] of Object.entries(selectedIR.endpoints)) {
      if (endpoints.has(id)) return failed("SYNC_EXPOSED_MISMATCH");
      if (authority?.admissions.has(id) && snapshot.basePath !== "/")
        return failed("SYNC_GENERATION_INVALID");
      endpoints.set(id, endpoint);
      endpointPins.set(id, pins[id]);
    }
  }
  if (snapshots.size !== snapshotBytes.size)
    return failed("SYNC_SNAPSHOT_SET_MISMATCH");
  if (
    !equal(Object.fromEntries(endpointPins), lock.endpoints) ||
    [...endpoints.values()].some(({ query }) =>
      query.invalidates?.some(
        (id) => endpoints.get(id)?.query.kind !== "query",
      ),
    )
  )
    return failed("SYNC_EXPOSED_MISMATCH");
  const selectedIR: ContractIR = Object.freeze({
    irVersion: 1,
    endpoints: Object.freeze(Object.fromEntries(endpoints)),
    schemas: Object.freeze(Object.fromEntries(schemas)),
    sources: Object.freeze(Object.fromEntries(sources)),
  });
  try {
    const generated = render({ generatedRoot, ir: selectedIR }, profile);
    // Do not echo diagnostics from a lower layer that may contain contract text.
    if (!generated.ok) return failed("SYNC_GENERATION_INVALID");
    const { plan, artifacts } = generated.value;
    if (generationInputDigest(context, plan) !== lock.generationInputDigest)
      return failed("SYNC_GENERATION_INPUT_MISMATCH");
    if (
      !equal(
        Object.fromEntries(
          artifacts.map((artifact) => [artifact.path, artifactPin(artifact)]),
        ),
        lock.artifacts,
      )
    )
      return failed("SYNC_ARTIFACT_PIN_MISMATCH");
    return {
      ok: true,
      value: {
        ...generated.value,
        lock,
        lockDigest,
        lockText,
        context,
        snapshots: Object.freeze(Object.fromEntries(snapshots)),
        selectedIR,
      },
      diagnostics: [],
    };
  } catch {
    return failed("SYNC_GENERATION_INVALID");
  }
}

/** Compare byte observations only; the caller is responsible for safe reads and path-state checks. */
export function verifyArtifactBytes(
  lock: BaselineLock,
  observed: ReadonlyMap<string, Uint8Array>,
): Outcome<true> {
  for (const [path, { digest }] of Object.entries(lock.artifacts)) {
    const bytes = observed.get(path);
    if (bytes === undefined) return failed("SYNC_ARTIFACT_MISSING");
    if (byteDigest(bytes) !== digest)
      return failed("SYNC_ARTIFACT_BYTES_MISMATCH");
  }
  return { ok: true, value: true, diagnostics: [] };
}
