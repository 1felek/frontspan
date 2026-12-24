import { join } from "node:path";
import { outputNormalizationVersion } from "./codegen/artifacts/index.js";
import {
  prepareFirstGeneration,
  projectFirstGenerationSnapshot,
} from "./codegen/sync/first-generation.js";
import { byteDigest } from "./codegen/sync/snapshot-bytes.mjs";
import { offlineReplayPins } from "./codegen/sync/workflow.js";
import { captureSelectedSwagger } from "./producer.mjs";

export const pilotSelection = Object.freeze({
  id: "widgets.read",
  resourceId: "widgets",
  source: Object.freeze({ method: "GET", path: "/widgets/{id}" }),
});
export const endpointId = pilotSelection.id;
export const options = Object.freeze({ evidence: Object.freeze([]) });
export const toolchain = Object.freeze({
  frontspan: "0.0.0",
  // Matches the bundled jsonschema pin; installed-producer/package.py enforces it.
  parser: "1.5.0",
  emitter: "0.0.0",
  formatter: outputNormalizationVersion,
});

// Inputs are Core's checked captures, not an alternate source of authority.
function capturePilot(rawDigest, inputs) {
  const { root, config, effective, rawPath, generatedRoot } = inputs;
  const endpoint = config.endpoints[0]?.value;
  if (
    config.endpoints.length !== 1 ||
    config.resources.length !== 1 ||
    config.root.value.modules?.codegen !== true ||
    effective.profile !== null ||
    generatedRoot !== "src/generated" ||
    endpoint?.id !== endpointId ||
    endpoint.resourceId !== pilotSelection.resourceId ||
    endpoint.domain !== "widgets" ||
    endpoint.name !== "readWidget" ||
    endpoint.source.method !== pilotSelection.source.method ||
    endpoint.source.path !== pilotSelection.source.path ||
    endpoint.execution.mode !== "types-only" ||
    endpoint.response.kind !== "data" ||
    rawPath !== "frontspan/contracts/widgets.swagger.json"
  )
    return { ok: false, code: "PILOT_SCOPE_MISMATCH" };

  const captured = captureSelectedSwagger({
    rootFile: join(root, rawPath),
    rawDigest,
    selection: {
      ...endpoint,
      query: endpoint.query ?? { kind: "none" },
      policyRef: endpoint.id,
    },
  });
  if (!captured.ok) return { ok: false, code: captured.diagnostics[0].code };

  const { catalog, operationFindings, ir, basePath } = captured.value;
  const pins = offlineReplayPins(config, effective, options);
  return {
    ok: true,
    input: {
      resourceId: endpoint.resourceId,
      endpoint,
      catalog,
      operationFindings,
      selectedIR: ir,
      basePath,
      contractPath: rawPath,
      rawDigest,
      settings: {
        ...pins,
        generatedRoot,
        toolchain,
        profile: { mode: "types" },
      },
    },
  };
}

export function replayProposal({ rawDigest, snapshotDigest }, inputs) {
  const captured = capturePilot(rawDigest, inputs);
  if (!captured.ok) return captured;
  const prepared = prepareFirstGeneration({
    ...captured.input,
    snapshotDigest,
    snapshotBytes: inputs.snapshotBytes,
  });
  if (!prepared.ok) return { ok: false, code: prepared.diagnostics[0].code };

  return {
    ok: true,
    evidence: {
      configDigest: captured.input.settings.configDigest,
      nextLockText: prepared.value.lockText,
      nextArtifacts: Object.fromEntries(
        prepared.value.artifacts.map(({ path, content }) => [path, content]),
      ),
    },
  };
}

export function recapture(grant, inputs) {
  const proposal = replayProposal(grant, inputs);
  if (!proposal.ok) throw new Error(proposal.code);
  return proposal.evidence;
}

// Only the unsigned fixture summary uses an in-memory snapshot. The writer
// callback above still requires Core's captured, independently pinned bytes.
export function replayUnsignedFixture(rawDigest, inputs) {
  const captured = capturePilot(rawDigest, inputs);
  if (!captured.ok) return captured;
  const snapshot = projectFirstGenerationSnapshot(captured.input);
  if (!snapshot.ok) return { ok: false, code: snapshot.diagnostics[0].code };
  const snapshotDigest = byteDigest(snapshot.value);
  const prepared = prepareFirstGeneration({
    ...captured.input,
    snapshotDigest,
    snapshotBytes: snapshot.value,
  });
  if (!prepared.ok) return { ok: false, code: prepared.diagnostics[0].code };
  return {
    ok: true,
    status: "unsigned-proposal",
    authorized: false,
    snapshotDigest,
    artifacts: prepared.value.artifacts.map(({ path, digest }) => ({
      path,
      digest,
    })),
  };
}
