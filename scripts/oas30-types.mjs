// Private workspace composition. Neither package depends on the other or
// exports an importer. Only the configured capture can supply generation IR.
import { captureSelection } from "../packages/openapi/preflight/oas30/catalog.mjs";
import { planGeneration } from "../packages/codegen/src/plan/index.ts";
import { emitTypeArtifacts } from "../packages/codegen/src/types/index.ts";
import { finalizeArtifacts } from "../packages/codegen/src/artifacts/index.ts";

import { checkRenderWork } from "./oas30-work.mjs";
function outputLimit() {
  return {
    ok: false,
    diagnostics: [
      {
        phase: "generate",
        severity: "error",
        code: "GEN_OUTPUT_LIMIT",
        message: "The configured generation work limit was exceeded.",
      },
    ],
  };
}
function invalid() {
  return {
    ok: false,
    diagnostics: [
      {
        phase: "generate",
        severity: "error",
        code: "GEN_INVALID_INPUT",
        message: "The configured selection cannot be generated.",
      },
    ],
  };
}
export async function generateConfiguredTypes(request) {
  const selection = await captureSelection(request);
  if (!selection.ok) return selection;
  try {
    const { selectedIR: ir, generatedRoot } = selection.value;
    const rendered = renderTypes(ir, generatedRoot);
    if (!rendered.ok) return rendered;
    return {
      ok: true,
      value: { ...selection.value, ...rendered.value },
      diagnostics: selection.diagnostics,
    };
  } catch {
    return invalid();
  }
}

export function renderTypes(ir, generatedRoot) {
  try {
    if (!generatedRoot || !Object.keys(ir.endpoints).length) return invalid();
    const input = { ir, generatedRoot };
    const plan = planGeneration(input);
    if (!plan.ok) return plan;
    if (!checkRenderWork(ir, plan.value)) return outputLimit();
    // The combined emitter runs the same type and barrel renderers with one
    // shared index. Finalization is atomic and never writes to the project.
    const drafts = emitTypeArtifacts(input, plan.value);
    if (!drafts.ok)
      return drafts.diagnostics.length <= 256 ? drafts : outputLimit();
    const output = finalizeArtifacts(plan.value, drafts.value);
    if (!output.ok) return output;
    return {
      ok: true,
      value: { plan: plan.value, artifacts: output.value },
      diagnostics: output.diagnostics,
    };
  } catch {
    return invalid();
  }
}
