import { normalize } from "../../src/normalize/index.ts";
import { ResolutionError } from "../../src/resolve/references.ts";
import { captureGraph } from "./graph.mjs";
import { applyPolicy } from "./policy.mjs";

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function failure(phase, code, message) {
  return freeze({
    ok: false,
    diagnostics: [{ phase, code, message, severity: "error" }],
  });
}
export async function captureCatalog(request) {
  let phase = "resolve";
  try {
    const graph = await captureGraph(request);
    if (!graph.ok) return graph;
    phase = "normalize";
    const { resolved } = graph.value;
    const normalized = normalize(resolved);
    const result = normalized.ok
      ? applyPolicy(resolved, normalized)
      : normalized;
    if (result.diagnostics.length > 256)
      return failure(
        phase,
        "IR_LIMIT",
        "The catalog diagnostic limit was exceeded.",
      );
    if (!result.ok) return freeze(result);
    return freeze({ ...result, value: { ...result.value, ...graph.value } });
  } catch (error) {
    if (error instanceof ResolutionError)
      return failure("resolve", error.code, error.message);
    return failure(
      phase,
      phase === "resolve" ? "REF_INVALID" : "IR_INVALID_STRUCTURE",
      "The admitted document cannot be projected.",
    );
  }
}
