import { ResolutionError, resolveGraph } from "../../src/resolve/references.ts";
import { captureWithForms } from "./capture.mjs";
import { schemaIdentity } from "../../src/internal/contracts.ts";

function invalid() {
  throw new ResolutionError("REF_INVALID");
}

// Only the typed walk can designate a mapping. Copy just those maps and
// their ancestors; never rewrite lookalikes in arbitrary JSON payloads.
function project(node, replacements) {
  if (!node || typeof node !== "object") return node;
  if (!Object.isFrozen(node)) invalid();
  const replacement = replacements.get(node);
  if (replacement) return Object.freeze(replacement);
  let copy;
  for (const key of Object.keys(node)) {
    const child = project(node[key], replacements);
    if (child === node[key]) continue;
    copy ??= Array.isArray(node) ? node.slice() : { ...node };
    copy[key] = child;
  }
  return copy ? Object.freeze(copy) : node;
}

// Normalize visits a Path Item once per effective path. Bound the extra
// work, including reusable transport objects and inherited security, before
// materializing any operations. Never expand a schema reference.
function checkExpansion(json, aliases) {
  let nodes = 100_000;
  let work = 8 * 1024 ** 2;
  function charge(value, length, pathItem = false) {
    work -= length + (typeof value === "string" ? value.length : 0);
    if (--nodes < 0 || work < 0) throw new ResolutionError("REF_LIMIT");
    if (!value || typeof value !== "object") return;
    const pointer = aliases.get(value);
    if (pointer !== undefined) {
      // Already checked canonical edge, not an authored URI.
      if (pointer.length > work) throw new ResolutionError("REF_LIMIT");
      let target = json;
      for (const token of pointer.slice(1).split("/"))
        target = target[token.replaceAll("~1", "/").replaceAll("~0", "~")];
      charge(target, pointer.length, pathItem);
      return;
    }
    for (const key of Object.keys(value)) {
      let size = length + 1 + key.length;
      for (const char of key) if (char === "~" || char === "/") size++;
      charge(value[key], size);
      if (
        pathItem &&
        json.security &&
        ["get", "put", "post", "delete", "options", "head", "patch"].includes(
          key,
        ) &&
        !Object.hasOwn(value[key], "security")
      )
        charge(json.security, 9);
    }
  }
  // The normalizer materializes even unused security aliases, including
  // the full OAuth scopes map. Charge them before allocating the catalog.
  if (json.components?.securitySchemes)
    charge(
      json.components.securitySchemes,
      "/components/securitySchemes".length,
    );
  for (const [path, item] of Object.entries(json.paths)) {
    if (!path.startsWith("/")) continue;
    charge(item, path.length + 7, true);
  }
}

// Private handoff from captureOriginal only. The temporary root is never
// published as raw evidence, nor is a loader granted to the graph.
export async function captureGraph(request, configured) {
  const negations = [];
  const declarations = [];
  const transports = new Map();
  const expected = new Map();
  const replacements = new Map();
  const aliases = new Map();
  const admitted = await captureWithForms(request, {
    configured,
    transport(pointer, kind, node) {
      transports.set(pointer, { kind, node });
    },
    schema(pointer, negated) {
      declarations.push(pointer);
      if (negated) negations.push(pointer);
    },
    edge(from, to, { mapping, name, alias }) {
      if (expected.has(from)) invalid();
      expected.set(from, to);
      if (alias) aliases.set(alias, to);
      if (!mapping) return;
      if (!replacements.has(mapping)) replacements.set(mapping, { ...mapping });
      replacements.get(mapping)[name] = `#${to}`;
    },
  });
  if (!admitted.ok) return admitted;
  const { resourceId, rootDocumentId, dialect, json, rawDigest } =
    admitted.value;
  const root = Object.freeze({ json: project(json, replacements), rawDigest });
  const graph = resolveGraph(
    {
      resourceId,
      rootDocumentId,
      dialect,
      root,
      limits: { refs: expected.size, nonSchemaHops: 64 },
    },
    () => {
      throw new ResolutionError("REF_FORBIDDEN");
    },
  );
  if (
    graph.resourceId !== resourceId ||
    graph.rootDocumentId !== rootDocumentId ||
    graph.dialect !== dialect ||
    Object.keys(graph.documents).length !== 1 ||
    graph.documents[rootDocumentId] !== root ||
    graph.refs.length !== expected.size
  )
    invalid();
  for (const edge of graph.refs) {
    if (
      edge.fromDocumentId !== rootDocumentId ||
      edge.toDocumentId !== rootDocumentId ||
      expected.get(edge.fromPointer) !== edge.toPointer ||
      !expected.delete(edge.fromPointer)
    )
      invalid();
    Object.freeze(edge);
  }
  checkExpansion(json, aliases);
  const resolved = Object.freeze({
    ...graph,
    documents: Object.freeze({
      [rootDocumentId]: Object.freeze({ json, rawDigest }),
    }),
    refs: Object.freeze(graph.refs),
  });
  // IR v1 has no not field. Retain the relationship without pretending it
  // is an ordinary positive schema edge or enabling it for selection.
  const id = (pointer) => schemaIdentity(resourceId, rootDocumentId, pointer);
  const notEdges = negations
    .sort()
    .map((pointer) => ({ from: id(pointer), to: id(pointer + "/not") }));
  return { ok: true, value: { resolved, notEdges }, declarations, transports };
}
