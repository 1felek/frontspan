import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { inspectRevision } from "@frontspan/core/config-writer";
import { parseStrictJson } from "@frontspan/core/strict-json";
import { outputNormalizationVersion } from "../src/artifacts/index.js";
import { canonicalJson } from "../src/plan/canonical.js";
import {
  baselineLockPath,
  snapshotPath,
  type BaselineLock,
} from "../src/sync/baseline-lock.js";
import { resolveCapture } from "../src/sync/capture.js";
import { checkScope } from "../src/sync/capture-input.mjs";
import { openSyncObservation } from "../src/sync/local-observation.mjs";
import { regeneratePinned } from "../src/sync/regenerate.js";
import {
  eligibleConfig,
  eligibleSelection,
  rawPath,
} from "./runtime-eligibility.js";
import {
  byteDigest,
  snapshotUtf8,
  utf8Bytes,
} from "../src/sync/snapshot-bytes.mjs";
import { offlineReplayPins } from "../src/sync/workflow.js";

const options = { evidence: [] } as const;
const toolchain = Object.freeze({
  frontspan: "0.0.0",
  parser: "1.5.0",
  emitter: "0.0.0",
  formatter: "0.0.0",
});
type Inputs = Readonly<{
  root: string;
  revision: string;
  configDigest: string;
  policyDigest: string;
  toolchain: BaselineLock["toolchain"];
}>;
type Reader = Awaited<ReturnType<typeof openSyncObservation>>;
function requireMatch(value: unknown): asserts value {
  if (!value) throw new TypeError();
}
function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// Detach both sets of independent pins before the first asynchronous read.
function pins({
  root,
  revision,
  configDigest,
  policyDigest,
  toolchain: installed,
}: Inputs) {
  checkScope(installed, Object.keys(toolchain));
  requireMatch(
    outputNormalizationVersion === toolchain.formatter &&
      canonicalJson(installed) === canonicalJson(toolchain),
  );
  return { root, revision, configDigest, policyDigest };
}
async function file(reader: Reader, path: string) {
  const observed = await reader.observe(path);
  requireMatch(observed.kind === "file");
  return observed.bytes;
}
async function revision(reader: Reader, expected: string) {
  await reader.sameProject();
  const result = await inspectRevision(reader.root, options);
  requireMatch(result.ok && result.revision === expected);
  return result;
}
async function current(
  input: ReturnType<typeof pins>,
  mode: "types-only" | "direct",
) {
  const reader = await openSyncObservation(input.root);
  const { documents } = await revision(reader, input.revision);
  requireMatch(documents.length === 3);
  const authored = await loadConfig(reader.root);
  const effective = await loadEffectiveConfig(reader.root, options);
  requireMatch(
    authored.ok &&
      effective.ok &&
      eligibleConfig(authored.config, effective.config, mode),
  );
  const config = authored.config;
  const actual = offlineReplayPins(config, effective.config, options);
  requireMatch(
    actual.configDigest === input.configDigest &&
      actual.policyDigest === input.policyDigest,
  );
  for (const { file: path, value } of [
    config.root,
    ...config.resources,
    ...config.endpoints,
  ]) {
    const bytes = await file(reader, path);
    requireMatch(
      documents.find((doc) => doc.file === path)?.digest ===
        byteDigest(bytes) &&
        canonicalJson(parseStrictJson(snapshotUtf8(bytes))) ===
          canonicalJson(value),
    );
  }
  return {
    reader,
    config,
    documents,
    settings: Object.freeze({
      ...actual,
      generatedRoot: config.paths.generated,
      toolchain,
    }),
  };
}

/** Read-only pre-render gate. The staged Core revision still covers the old
 * lock and snapshot. Neither a candidate lock nor a runtime grant exists yet.
 * Physical identity, custody and locked recapture remain separate gates. */
export async function replayRuntimeBaseline(
  original: Inputs,
  staged: Inputs,
  accepted: Parameters<typeof resolveCapture>,
) {
  try {
    const before = pins(original);
    const after = pins(staged);
    const [scope, encoded, entries] = accepted;
    const resolved = resolveCapture(scope, encoded, entries);
    requireMatch(
      resolved &&
        scope.mode === "types" &&
        before.revision === resolved.capture.revision,
    );
    const { snapshotDigest, rawDigest } = scope;
    const baseline = await current(before, "types-only");
    const candidate = await current(after, "direct");
    requireMatch(
      baseline.reader.root !== candidate.reader.root &&
        canonicalJson(baseline.config.root.value.project) ===
          canonicalJson(candidate.config.root.value.project),
    );
    for (const { file: path, digest } of baseline.documents)
      requireMatch(resolved.capture.files[path]?.digest === digest);
    const authored = new Set(baseline.documents.map((doc) => doc.file));
    for (const path of Object.keys(resolved.capture.files)) {
      const expected = resolved.read(path)!;
      requireMatch(equal(await file(baseline.reader, path), expected));
      if (!authored.has(path))
        requireMatch(equal(await file(candidate.reader, path), expected));
    }
    for (const name of ["service", "schemas"]) {
      const path = `src/generated/widgets/${name}.ts`;
      for (const { reader } of [baseline, candidate])
        requireMatch((await reader.observe(path)).kind === "absent");
    }
    const snapshot = resolved.read(snapshotPath("widgets", snapshotDigest)!)!;
    const replay = regeneratePinned(
      resolved.read(baselineLockPath),
      new Map([["widgets", snapshot]]),
      { ...baseline.settings, profile: { mode: "types" } },
    );
    requireMatch(replay.ok);
    const { snapshots, plan, artifacts, lockDigest, lock } = replay.value;
    const verified = snapshots.widgets;
    requireMatch(eligibleSelection(verified, baseline.config));
    for (const { path, content } of artifacts)
      requireMatch(equal(utf8Bytes(content), resolved.read(path)!));
    await revision(baseline.reader, before.revision);
    await revision(candidate.reader, after.revision);
    return Object.freeze({
      baseline: Object.freeze({
        ...baseline.settings,
        capture: resolved.capture,
        lockDigest,
        snapshotDigest,
        endpoint: verified.selectedIR.endpoints["widgets.read"],
        exposedDigest: verified.endpointPins["widgets.read"].exposedDigest,
        typePlanInputDigest: plan.inputDigest,
        finalPlanInputDigest: plan.inputDigest,
        generationInputDigest: lock.generationInputDigest,
      }),
      candidate: Object.freeze({
        ...candidate.settings,
        stagedRevision: after.revision,
        endpoint: candidate.config.endpoints[0].value,
        resource: candidate.config.resources[0].value,
      }),
      rawPath,
      rawDigest,
      sourceDigest: verified.resourcePin.sourceDigest,
      readRaw: () => resolved.read(rawPath)!,
    });
  } catch {
    return undefined;
  }
}
