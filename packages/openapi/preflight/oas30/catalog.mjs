import {
  child,
  Context,
  InvalidInput,
  keys,
  ordered,
} from "../../src/normalize/context.ts";
import { Transport } from "../../src/normalize/transport.ts";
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
// Reusable declarations have no effective operation to attach findings to.
// Check global syntax and identity here, but leave supported media and
// serialization decisions to the actual operation, including its overrides.
function checkTransport(resolved, transports) {
  const ctx = new Context(resolved);
  const transport = new Transport(
    ctx,
    new Schemas(ctx),
    ctx.value(ctx.root),
    ctx.root,
  );
  const header = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/u;
  for (const pointer of [...transports.keys()].sort()) {
    const { kind, node } = transports.get(pointer);
    const at = { documentId: resolved.rootDocumentId, pointer };
    if (
      kind === "parameter" &&
      node.in !== undefined &&
      (!node.name ||
        (node.in === "header" && !header.test(node.name)) ||
        (node.in === "path" && node.required !== true))
    )
      ctx.invalid(at, "Invalid parameter declaration.");
    if (kind === "response" || kind === "encoding") {
      const names = new Set();
      for (const name of keys(node.headers ?? {})) {
        const location = child(at, "headers", name);
        if (!header.test(name))
          ctx.invalid(location, "Invalid response header name.");
        if (names.has(name.toLowerCase()))
          ctx.fail(
            location,
            "IR_HEADER_COLLISION",
            "Header names have the same case-insensitive identity.",
          );
        names.add(name.toLowerCase());
      }
    }
    const media = keys(node.content ?? {});
    if (
      (kind === "body" && !media.length) ||
      (kind === "parameter" &&
        (node.schema === undefined
          ? media.length !== 1
          : node.content !== undefined))
    )
      ctx.invalid(at, "Invalid content declaration.");
    // Same package-internal media grammar and canonical identity as Transport.responses.
    const seen = new Set();
    for (const name of media)
      transport.medium(seen, child(at, "content", name), name);
  }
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
    checkTransport(resolved, graph.transports);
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
