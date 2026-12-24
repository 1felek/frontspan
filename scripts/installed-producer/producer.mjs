// Co-emitted with the private importer and types-only Codegen modules. This
// module does not authenticate input or provide any apply/baseline authority.
import { importPinnedSwaggerOffline } from "./resolve/index.js";
import { normalize } from "./normalize/index.js";
import { select } from "./select/index.js";
import { planGeneration } from "./codegen/plan/index.js";
import { emitTypeArtifacts } from "./codegen/types/index.js";
import { finalizeArtifacts } from "./codegen/artifacts/index.js";

export function captureSelectedSwagger({ rootFile, rawDigest, selection }) {
  const imported = importPinnedSwaggerOffline(
    { rootFile, resourceId: selection.resourceId },
    rawDigest,
  );
  if (!imported.ok) return imported;
  const normalized = normalize(imported.value);
  if (!normalized.ok) return normalized;
  const { catalog, operationFindings } = normalized.value;
  const selected = select(catalog, [selection], operationFindings);
  if (!selected.ok) return selected;
  return {
    ok: true,
    value: {
      catalog,
      operationFindings,
      ir: selected.value,
      basePath:
        imported.value.documents[imported.value.rootDocumentId].json.basePath ??
        "/",
    },
  };
}

export function renderTypes(ir, generatedRoot) {
  // No runtime profile or service authority can be passed through this seam.
  const input = { ir, generatedRoot };
  const plan = planGeneration(input);
  if (!plan.ok) return plan;
  const emitted = emitTypeArtifacts(input, plan.value);
  if (!emitted.ok) return emitted;
  const artifacts = finalizeArtifacts(plan.value, emitted.value);
  if (!artifacts.ok) return artifacts;
  return { ok: true, value: { plan: plan.value, artifacts: artifacts.value } };
}
