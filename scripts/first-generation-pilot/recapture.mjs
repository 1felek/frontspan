import { join } from "node:path";
import { prepareFirstGeneration } from "./codegen/sync/first-generation.js";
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
  parser: "1.18.1",
  emitter: "0.0.0",
  formatter: "3.10.1",
});

// Inputs are Core's checked captures, not an alternate source of authority.
export function replayProposal({ rawDigest, snapshotDigest }, inputs) {
  const { root, config, effective, rawPath, snapshotBytes, generatedRoot } =
    inputs;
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
  const prepared = prepareFirstGeneration({
    resourceId: endpoint.resourceId,
    endpoint,
    catalog,
    operationFindings,
    selectedIR: ir,
    basePath,
    contractPath: rawPath,
    rawDigest,
    snapshotDigest,
    snapshotBytes,
    settings: { ...pins, generatedRoot, toolchain, profile: { mode: "types" } },
  });
  if (!prepared.ok) return { ok: false, code: prepared.diagnostics[0].code };

  return {
    ok: true,
    evidence: {
      configDigest: pins.configDigest,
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
