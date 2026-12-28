import {
  child,
  Context,
  InvalidInput,
  keys,
  ordered,
} from "../../src/normalize/context.ts";
import { Transport } from "../../src/normalize/transport.ts";
import { Schemas } from "../../src/normalize/schemas.ts";
import {
  operationIdentity,
  schemaIdentity,
} from "../../src/internal/contracts.ts";
import { normalize } from "../../src/normalize/index.ts";
import { ResolutionError } from "../../src/resolve/references.ts";
import { select } from "../../src/select/index.ts";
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
export function captureCatalog(request) {
  return configuredCatalog(request);
}

async function configuredCatalog(request, configured) {
  let phase = "resolve";
  try {
    const graph = await captureGraph(request, configured);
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

// Distinct endpoint IDs may expose one operation. The selector copies each
// endpoint transport into its output, but the graph charged the operation
// only once. Bound additional copies before canonicalization.
function withinSelectionLimit(source, intents, findings) {
  const weights = new Map();
  let nodes = 100_000;
  let units = 8 * 1024 ** 2;
  function charge(value) {
    if (--nodes < 0) return false;
    if (typeof value === "string") units -= value.length;
    if (units < 0) return false;
    if (value && typeof value === "object") {
      for (const key of Object.keys(value)) {
        units -= key.length;
        if (!charge(value[key])) return false;
      }
    }
    return true;
  }
  for (const { operationId } of findings)
    weights.set(operationId, (weights.get(operationId) ?? 0) + 1);
  let diagnostics = 0;
  for (const intent of intents) {
    const id = operationIdentity(
      intent.resourceId,
      intent.source.method,
      intent.source.path,
    );
    const operation = source.operations[id];
    diagnostics += operation ? (weights.get(id) ?? 0) : 1;
    if (diagnostics > 256 || !charge(intent)) return false;
    if (
      operation &&
      !charge([operation.parameters, operation.request, operation.responses])
    )
      return false;
  }
  return true;
}

export function captureSelection(request) {
  return captureConfiguredSelection(request);
}

export async function captureConfiguredSelection(request, onConfigured) {
  let intents, generatedRoot;
  const admitted = await configuredCatalog(
    request,
    (endpoints, root, ...config) => {
      onConfigured?.(...config);
      generatedRoot = root;
      intents = freeze(endpoints);
    },
  );
  if (!admitted.ok) return admitted;
  const { catalog, resolved, operationFindings, notEdges } = admitted.value;
  const source = catalog.sources[resolved.resourceId];
  const selected = reselect({
    source,
    schemas: catalog.schemas,
    intents,
    operationFindings,
    notEdges,
    rawDigest: resolved.documents[resolved.rootDocumentId].rawDigest,
    dialect: resolved.dialect,
  });
  if (!selected.ok) return selected;
  return freeze({
    ok: true,
    value: {
      ...admitted.value,
      generatedRoot,
      ...(onConfigured && { intents }),
      selectedIR: selected.value,
    },
    diagnostics: admitted.diagnostics,
  });
}

export function reselect({
  source,
  schemas,
  intents,
  operationFindings,
  notEdges,
  rawDigest,
  dialect,
}) {
  const invalid = () =>
    failure(
      "select",
      "IR_CATALOG_INVALID",
      "The configured catalog binding is incomplete.",
    );
  const limit = () =>
    failure(
      "select",
      "IR_LIMIT",
      "Selection exceeds the private catalog limits.",
    );
  try {
    if (
      !intents?.length ||
      !Array.isArray(operationFindings) ||
      source?.documentDigest !== rawDigest ||
      source.version !== dialect
    )
      return invalid();
    const catalog = { sources: { [source.resourceId]: source }, schemas };
    // IR v1 cannot express negation. Its source node must be a hard blocker
    // for the existing closure walk; never reinterpret not as a positive edge.
    for (const { from, to } of notEdges) {
      const parent = catalog.schemas[from];
      if (
        !catalog.schemas[to] ||
        !parent?.unsupported?.includes(parent.origin.pointer + "/not")
      )
        return invalid();
    }
    if (!withinSelectionLimit(source, intents, operationFindings))
      return limit();
    const selected = select(catalog, intents, operationFindings);
    if (selected.diagnostics.length > 256) return limit();
    return freeze(selected);
  } catch {
    return invalid();
  }
}
