import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, loadEffectiveConfig } from "@frontspan/core/config";
import { offlineReplayPins } from "../../src/sync/workflow.js";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { artifactPin, baselineLockPath } from "../../src/sync/baseline-lock.js";
import { verifySnapshot } from "../../src/sync/snapshot.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import {
  audit,
  bytes,
  canonical,
  fixture,
  hash,
  operation,
  path,
  recursiveCandidate,
  resource,
  state,
} from "./diff-fixture.mjs";
import { create, withProject } from "./ownership-fixture.mjs";
import { pass } from "./snapshot-fixture.mjs";

export { resource as workflowResource };

// Known answers from B's fixture mutations, independent of preview and replay.
// requiredChanges are subsets of the redacted change records (no IDs).
export const workflowExpectations = {
  compatible: {
    classification: "compatible",
    usablePlan: true,
    requiredChanges: [
      { boundary: "source", kind: "operation-added", severity: "compatible" },
    ],
    changedPaths: [],
    impactedPaths: [],
  },
  breaking: {
    classification: "breaking",
    usablePlan: true,
    requiredChanges: [
      { boundary: "source", kind: "request", severity: "compatible" },
      { boundary: "source", kind: "response", severity: "breaking" },
      { boundary: "exposed", kind: "request", severity: "compatible" },
      { boundary: "exposed", kind: "response", severity: "breaking" },
    ],
    changedPaths: [path("shared/types")],
    impactedUnchangedPaths: [path("index")],
    unimpactedPaths: [path("widgets/types")],
  },
  "review-required": {
    classification: "review-required",
    usablePlan: true,
    requiredChanges: [
      {
        boundary: "source",
        kind: "unexplained-raw-drift",
        severity: "review-required",
      },
    ],
    changedPaths: [],
  },
  invalid: { classification: "invalid", usablePlan: false, changedPaths: null },
};

const baseSettings = Object.freeze({
  generatedRoot: "src/generated",
  toolchain: Object.freeze({
    frontspan: "0.0.0",
    parser: "1.18.1",
    emitter: "0.0.0",
    formatter: "3.10.1",
  }),
  profile: Object.freeze({ mode: "types" }),
});

function side(lockPath, lock, snapshotBytes, artifacts, settings) {
  const digest = lock.resources[resource].snapshotDigest;
  return {
    lockPath,
    snapshotPath: `frontspan/contracts/.snapshots/${resource}/${digest.slice(7)}.json`,
    lockBytes: bytes(lock),
    snapshots: new Map([[resource, snapshotBytes]]),
    settings,
    artifacts,
  };
}

function provision(lockPath, snapshot, settings) {
  const snapshotBytes = bytes(snapshot);
  const { resourcePin, selectedIR, endpointPins } = pass(
    verifySnapshot(resource, snapshotBytes),
  );
  const { generatedRoot, configDigest, policyDigest, toolchain } = settings;
  const input = { ir: selectedIR, generatedRoot };
  const plan = pass(planGeneration(input));
  const artifacts = pass(
    finalizeArtifacts(plan, pass(emitTypeArtifacts(input, plan))),
  );
  const lock = {
    lockVersion: 1,
    irVersion: 1,
    configSchemaVersion: 1,
    policyDigest,
    toolchain,
    generationInputDigest: hash(
      canonical({
        version: 1,
        generatedRoot,
        configDigest,
        policyDigest,
        toolchain,
        planInputDigest: plan.inputDigest,
      }),
    ),
    resources: { [resource]: resourcePin },
    endpoints: endpointPins,
    artifacts: Object.fromEntries(
      artifacts.map((artifact) => [artifact.path, artifactPin(artifact)]),
    ),
  };
  return side(lockPath, lock, snapshotBytes, artifacts, settings);
}

function candidate(kind, baseline, settings) {
  const lockPath = "candidate-lock.json";
  const { snapshot } = kind === "breaking" ? recursiveCandidate() : fixture();
  snapshot.source.documentDigest = hash(`synthetic candidate source: ${kind}`);
  if (kind === "compatible") {
    const added = operation("GET", "/archive", undefined, audit);
    snapshot.source.operations[added.id] = added;
  }
  if (kind !== "invalid") return provision(lockPath, snapshot, settings);

  // Pin the exact invalid bytes so rejection must not rely on a missing file
  // or whole-file digest mismatch. A dangling schema has no valid next output.
  delete snapshot.schemas[state];
  const snapshotBytes = bytes(snapshot);
  const { documentDigest, ...source } = snapshot.source;
  const { irVersion, basePath, schemas, blockedOperations } = snapshot;
  const lock = JSON.parse(baseline.lockBytes.toString("utf8"));
  lock.resources[resource] = {
    sourceVersion: source.version,
    rawDigest: documentDigest,
    snapshotDigest: hash(snapshotBytes),
    sourceDigest: hash(
      canonical({ irVersion, source, basePath, schemas, blockedOperations }),
    ),
  };
  return side(lockPath, lock, snapshotBytes, null, settings);
}

export async function withWorkflowFixture(kind, run) {
  if (!Object.hasOwn(workflowExpectations, kind))
    throw new Error(`Unknown workflow fixture: ${kind}`);
  const { snapshot } = fixture();

  return withProject({ baselineText: "{}\n", old: [] }, async ({ root }) => {
    const at = (relative) => join(root, relative);
    const putJson = (file, value) => create(root, file, bytes(value));
    await putJson("frontspan.config.json", {
      schemaVersion: 1,
      project: { name: "sync-workflow-fixture" },
      modules: { codegen: true },
    });
    await putJson(`frontspan/resources/${resource}.json`, {
      schemaVersion: 1,
      id: resource,
      kind: "http",
      contract: { kind: "file", path: "contracts/source.json" },
      upstream: { baseUrl: { kind: "env", name: "SYNTHETIC_URL" } },
      direct: {
        allowed: true,
        publicBaseUrl: { kind: "literal", value: "https://example.invalid" },
      },
    });
    for (const endpoint of Object.values(snapshot.endpoints)) {
      const { id, domain, name, source, execution, responseKind, query } =
        endpoint;
      const { method, path } = snapshot.source.operations[source.operationId];
      // Core indexes effective endpoint policy by the authored id (policyRef
      // in the snapshot); policyRef itself is not an authored config field.
      await putJson(`frontspan/endpoints/${domain}/${id.split(".")[1]}.json`, {
        schemaVersion: 1,
        id,
        domain,
        name,
        resourceId: source.resourceId,
        source: { method, path },
        execution,
        response: { kind: responseKind },
        query,
      });
    }
    const options = { evidence: [] };
    const authored = await loadConfig(root);
    const effective = await loadEffectiveConfig(root, options);
    if (!authored.ok || !effective.ok)
      throw new Error("Invalid synthetic config");
    const settings = {
      ...baseSettings,
      ...offlineReplayPins(authored.config, effective.config, options),
    };
    const baseline = provision(baselineLockPath, snapshot, settings);
    const next = candidate(kind, baseline, settings);
    await writeFile(at(baselineLockPath), baseline.lockBytes);
    for (const { path, content } of baseline.artifacts)
      await create(root, path, content);
    for (const entry of [baseline, next])
      await create(root, entry.snapshotPath, entry.snapshots.get(resource));
    await create(root, next.lockPath, next.lockBytes);

    // Recapture from the two fixed, provisioned roles, never from a lookup
    // key supplied by replacement lock bytes. After apply, pass the former
    // candidate as baseline evidence when checking the promoted lock.
    const capture = (lockPath, snapshotPath) => async () => ({
      lockBytes: await readFile(at(lockPath)),
      snapshots: new Map([[resource, await readFile(at(snapshotPath))]]),
      settings,
    });
    return run({
      root,
      options,
      captureBaseline: capture(baseline.lockPath, baseline.snapshotPath),
      captureCandidate: capture(next.lockPath, next.snapshotPath),
      at,
      baseline,
      next,
      expected: workflowExpectations[kind],
    });
  });
}
