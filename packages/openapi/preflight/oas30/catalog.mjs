import { Context, InvalidInput, ordered } from "../../src/normalize/context.ts";
import { Schemas } from "../../src/normalize/schemas.ts";
import { schemaIdentity } from "../../src/internal/contracts.ts";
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
// normalize seeds named components and effective operations. Reuse its schema
// queue for declarations outside that traversal (including not and unused
// transport objects), without fabricating operations or changing origins.
function completeSchemas(resolved, declarations, result) {
  const { catalog } = result.value;
  const { resourceId, rootDocumentId: documentId } = resolved;
  const missing = declarations.filter(
    (pointer) =>
      !Object.hasOwn(
        catalog.schemas,
        schemaIdentity(resourceId, documentId, pointer),
      ),
  );
  if (!missing.length) return;
  const ctx = new Context(resolved);
  ctx.indexRefs();
  const queue = new Schemas(ctx);
  for (const pointer of missing.sort()) queue.edge({ documentId, pointer });
  const extra = queue.finish();
  // References may lead back to an already-normalized component. Keep its
  // original node and warnings exactly once.
  for (const diagnostic of ctx.diagnostics) {
    if (!Object.hasOwn(catalog.schemas, diagnostic.schemaId))
      result.diagnostics.push(diagnostic);
  }
  catalog.schemas = ordered(Object.entries({ ...extra, ...catalog.schemas }));
}
export async function captureCatalog(request) {
  let phase = "resolve";
  try {
    const graph = await captureGraph(request);
    if (!graph.ok) return graph;
    phase = "normalize";
    const { resolved } = graph.value;
    const normalized = normalize(resolved);
    if (normalized.ok)
      completeSchemas(resolved, graph.declarations, normalized);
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
    if (error instanceof InvalidInput)
      return freeze({ ok: false, diagnostics: [error.diagnostic] });
    if (error instanceof ResolutionError)
      return failure("resolve", error.code, error.message);
    return failure(
      phase,
      phase === "resolve" ? "REF_INVALID" : "IR_INVALID_STRUCTURE",
      "The admitted document cannot be projected.",
    );
  }
}
