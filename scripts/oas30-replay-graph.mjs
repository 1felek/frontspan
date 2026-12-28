import { schemaEdges } from "../packages/codegen/src/plan/graph.ts";
import {
  operationIdentity,
  schemaIdentity,
} from "../packages/openapi/src/internal/contracts.ts";
import { canonicalJson } from "../packages/codegen/src/plan/canonical.ts";

export function requireValid(condition) {
  if (!condition) throw new Error("Invalid private replay.");
}
export const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function fields(value, required, optional = "") {
  const keys = required.split(" ");
  const allowed = new Set([...keys, ...optional.split(" ").filter(Boolean)]);
  requireValid(
    record(value) &&
      keys.every((k) => Object.hasOwn(value, k)) &&
      Object.keys(value).every((k) => allowed.has(k)),
  );
}
const text = (value) =>
  typeof value === "string" && value.length && !/\p{Cc}/u.test(value);
const pointer = (value) =>
  text(value) && value.startsWith("/") && !/~(?![01])/u.test(value);
const idAt = (pointer) => schemaIdentity("inventory", "root", pointer);
const escape = (key) => key.replaceAll("~", "~0").replaceAll("/", "~1");
const intents = ["catalog", "orders"].map((domain) => ({
  id: domain + ".detail",
  domain,
  name: domain + "Item",
  resourceId: "inventory",
  source: { method: "GET", path: "/" + domain + "/items/{itemId}" },
  execution: { mode: "types-only" },
  response: { kind: "data" },
  query: { kind: "none" },
  policyRef: domain + ".detail",
}));

// Check declarations at their typed original positions, including unused
// links and operations. An example or a property named security is not one.
function checkOriginal(document) {
  const absent = (node, key) => requireValid(!Object.hasOwn(node, key));
  const components = document.components ?? {};
  absent(document, "security");
  absent(document, "servers");
  absent(components, "securitySchemes");
  function links(map) {
    for (const link of Object.values(map ?? {})) absent(link, "server");
  }
  function responses(map) {
    for (const response of Object.values(map ?? {})) links(response?.links);
  }
  links(components.links);
  responses(components.responses);
  for (const [path, item] of Object.entries(document.paths)) {
    if (!path.startsWith("/")) continue;
    absent(item, "servers");
    for (const method of [
      "get",
      "post",
      "put",
      "patch",
      "delete",
      "head",
      "options",
      "trace",
    ]) {
      const operation = item[method];
      if (!operation) continue;
      absent(operation, "security");
      absent(operation, "servers");
      responses(operation.responses);
    }
  }
}

// The resolver already checked both ends in the original grammar. Preserve
// the kind in the attestation even for transport aliases without an IR node.
function kindAt(schemas, at) {
  requireValid(pointer(at));
  if (Object.hasOwn(schemas, idAt(at))) return "Schema";
  const parts = at.split("/");
  if (parts.length === 3 && parts[1] === "paths") return "PathItem";
  if (parts.at(-1) === "requestBody" && parts.length === 5)
    return "RequestBody";
  const kind = new Map([
    ["parameters", "Parameter"],
    ["responses", "Response"],
    ["requestBodies", "RequestBody"],
    ["headers", "Header"],
  ]).get(parts.at(-2));
  requireValid(kind);
  return kind;
}
function reference(schemas, edge) {
  const { fromDocumentId, fromPointer, toDocumentId, toPointer } = edge;
  requireValid(
    fromDocumentId === "root" &&
      toDocumentId === "root" &&
      pointer(fromPointer),
  );
  const kind = kindAt(schemas, toPointer);
  const mapping = /\/discriminator\/mapping\/([^/]*)$/u.exec(fromPointer);
  if (mapping) {
    const node = schemas[idAt(fromPointer.slice(0, mapping.index))];
    const name = mapping[1].replaceAll("~1", "/").replaceAll("~0", "~");
    requireValid(
      kind === "Schema" && node.discriminator.mapping[name] === idAt(toPointer),
    );
  } else {
    const owner = fromPointer.slice(0, -5);
    requireValid(
      fromPointer.endsWith("/$ref") && kindAt(schemas, owner) === kind,
    );
    if (kind === "Schema")
      requireValid(schemas[idAt(owner)].ref === idAt(toPointer));
  }
  return { fromDocumentId, fromPointer, toDocumentId, toPointer, kind };
}
function diagnostic({ phase, severity, code, origin, schemaId }) {
  return {
    phase,
    severity,
    code,
    origin,
    ...(schemaId !== undefined && { schemaId }),
  };
}
export function project(selection) {
  const {
    catalog,
    resolved,
    selectedIR,
    intents,
    generatedRoot,
    operationFindings,
    notEdges,
  } = selection.value;
  const { resourceId, rootDocumentId, dialect } = resolved;
  checkOriginal(resolved.documents[rootDocumentId].json);
  const source = catalog.sources[resourceId];
  const schemas = Object.fromEntries(
    Object.entries(catalog.schemas).map(([id, node]) => {
      const copy = { ...node };
      delete copy.description;
      delete copy.title;
      return [id, copy];
    }),
  );
  return {
    format: "oas30-private/1",
    irVersion: 1,
    resourceId,
    rootDocumentId,
    dialect,
    rawDigest: source.documentDigest,
    source,
    schemas,
    refs: resolved.refs.map((edge) => reference(schemas, edge)),
    notEdges,
    operationFindings: operationFindings.map(
      ({ operationId, diagnostic: d }) => ({
        operationId,
        diagnostic: diagnostic(d),
      }),
    ),
    findings: selection.diagnostics.map(diagnostic),
    blockedOperations: [
      ...new Set(operationFindings.map((f) => f.operationId)),
    ].sort(),
    intents,
    generatedRoot,
    endpoints: selectedIR.endpoints,
    selectedOperations: Object.keys(
      selectedIR.sources[resourceId].operations,
    ).sort(),
  };
}

export function validateGraph(snapshot) {
  fields(
    snapshot,
    "format irVersion resourceId rootDocumentId dialect rawDigest source schemas refs notEdges operationFindings findings blockedOperations intents generatedRoot endpoints selectedOperations",
  );
  const {
    source,
    resourceId,
    rootDocumentId,
    dialect,
    schemas,
    refs,
    notEdges,
    operationFindings,
    findings,
  } = snapshot;
  requireValid(
    snapshot.format === "oas30-private/1" &&
      snapshot.irVersion === 1 &&
      resourceId === "inventory" &&
      rootDocumentId === "root" &&
      typeof dialect === "string" &&
      /^3\.0\.[0-4]$/u.test(dialect) &&
      same(snapshot.intents, intents),
  );
  fields(
    source,
    "id resourceId kind version documentDigest operations securitySchemes",
  );
  requireValid(
    source.kind === "openapi" &&
      source.id === resourceId &&
      source.resourceId === resourceId &&
      source.version === dialect &&
      source.documentDigest === snapshot.rawDigest &&
      same(source.securitySchemes, {}) &&
      record(source.operations) &&
      record(schemas),
  );
  function origin(at) {
    fields(at, "resourceId documentId pointer sourceVersion");
    requireValid(
      at.resourceId === resourceId &&
        at.documentId === rootDocumentId &&
        at.sourceVersion === dialect &&
        pointer(at.pointer),
    );
  }
  const target = (id) => requireValid(text(id) && Object.hasOwn(schemas, id));
  function media(list) {
    requireValid(Array.isArray(list));
    for (const item of list) {
      fields(item, "contentType", "schema encoding");
      requireValid(text(item.contentType));
      if (item.schema !== undefined) target(item.schema);
      if (item.encoding !== undefined) {
        requireValid(record(item.encoding));
        for (const entry of Object.values(item.encoding))
          requireValid(
            record(entry) &&
              Object.entries(entry).every(([key, value]) =>
                key === "explode"
                  ? typeof value === "boolean"
                  : ["contentType", "style"].includes(key) && text(value),
              ),
          );
      }
    }
  }
  for (const [id, op] of Object.entries(source.operations)) {
    fields(
      op,
      "id method path tags origin parameters responses security",
      "operationId deprecated request",
    );
    requireValid(
      id === op.id &&
        ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(
          op.method,
        ) &&
        text(op.path) &&
        op.path.startsWith("/") &&
        (op.operationId === undefined || text(op.operationId)) &&
        (op.deprecated === undefined || typeof op.deprecated === "boolean") &&
        id === operationIdentity(resourceId, op.method, op.path) &&
        same(op.security, []) &&
        Array.isArray(op.tags) &&
        op.tags.every(text) &&
        Array.isArray(op.parameters) &&
        Array.isArray(op.responses),
    );
    origin(op.origin);
    for (const parameter of op.parameters) {
      fields(
        parameter,
        "name in required schema style explode allowReserved origin",
      );
      requireValid(
        text(parameter.name) &&
          text(parameter.style) &&
          ["path", "query", "header", "cookie"].includes(parameter.in) &&
          [
            parameter.required,
            parameter.explode,
            parameter.allowReserved,
          ].every((v) => typeof v === "boolean"),
      );
      origin(parameter.origin);
      target(parameter.schema);
    }
    if (op.request !== undefined) {
      fields(op.request, "required media");
      requireValid(typeof op.request.required === "boolean");
      media(op.request.media);
    }
    for (const response of op.responses) {
      fields(response, "status media headers");
      requireValid(text(response.status));
      media(response.media);
      requireValid(record(response.headers));
      Object.values(response.headers).forEach(target);
    }
  }
  const edges = new Map();
  requireValid(Array.isArray(refs) && refs.length <= 10000);
  for (const edge of refs) {
    requireValid(
      !edges.has(edge.fromPointer) && same(edge, reference(schemas, edge)),
    );
    edges.set(edge.fromPointer, edge);
  }
  // A Path Item alias changes the operation identity, not its declaration.
  // Check unused transport chains too, without expanding their contents.
  function terminal(pointer) {
    for (let hops = 0; ; hops++) {
      const edge = edges.get(pointer + "/$ref");
      if (!edge) return pointer;
      requireValid(hops < 64 && edge.kind !== "Schema");
      pointer = edge.toPointer;
    }
  }
  for (const edge of refs)
    if (edge.kind !== "Schema") terminal(edge.fromPointer.slice(0, -5));
  const methods = new Map();
  for (const op of Object.values(source.operations)) {
    const declared = "/paths/" + escape(op.path);
    if (!methods.has(declared)) methods.set(declared, []);
    methods.get(declared).push(op.method);
    const path = terminal(declared);
    requireValid(op.origin.pointer === path + "/" + op.method.toLowerCase());
  }
  // Each Path Item alias must expose the same methods as its target.
  for (const edge of refs) {
    if (edge.kind !== "PathItem") continue;
    const from = methods.get(edge.fromPointer.slice(0, -5)) ?? [];
    const to = methods.get(edge.toPointer) ?? [];
    requireValid(
      from.length === to.length && from.every((method) => to.includes(method)),
    );
  }
  const exclusions = new Set();
  const negatives = [];
  for (const [id, node] of Object.entries(schemas)) {
    fields(
      node,
      "id origin",
      "ref types enum properties required additionalProperties items allOf anyOf oneOf discriminator readOnly writeOnly format constraints unsupported",
    );
    origin(node.origin);
    const at = node.origin.pointer;
    requireValid(id === node.id && id === idAt(at));
    if (node.format !== undefined) requireValid(text(node.format));
    for (const key of ["readOnly", "writeOnly"])
      if (node[key] !== undefined) requireValid(typeof node[key] === "boolean");
    if (node.types !== undefined)
      requireValid(
        Array.isArray(node.types) &&
          node.types.length &&
          node.types.every((type) =>
            [
              "array",
              "boolean",
              "integer",
              "null",
              "number",
              "object",
              "string",
            ].includes(type),
          ),
      );
    if (node.required !== undefined)
      requireValid(
        Array.isArray(node.required) &&
          node.required.every((name) => typeof name === "string"),
      );
    if (node.properties !== undefined) requireValid(record(node.properties));
    if (node.additionalProperties !== undefined)
      requireValid(
        ["string", "boolean"].includes(typeof node.additionalProperties),
      );
    // Never carry arbitrary object payloads as ostensibly synthetic literals.
    if (node.enum !== undefined)
      requireValid(
        Array.isArray(node.enum) &&
          node.enum.every(
            (value) => value === null || typeof value !== "object",
          ),
      );
    if (node.constraints !== undefined)
      requireValid(
        record(node.constraints) &&
          Object.entries(node.constraints).every(([k, value]) => {
            if (k === "pattern")
              return typeof value === "string" && value.length <= 4096;
            if (k === "uniqueItems") return typeof value === "boolean";
            if (!Number.isFinite(value)) return false;
            if (k === "multipleOf") return value > 0;
            if (
              [
                "minimum",
                "maximum",
                "exclusiveMinimum",
                "exclusiveMaximum",
              ].includes(k)
            )
              return true;
            return (
              /^(?:min|max)(?:Length|Items|Properties)$/u.test(k) &&
              Number.isSafeInteger(value) &&
              value >= 0
            );
          }),
      );
    if (node.discriminator !== undefined) {
      fields(node.discriminator, "property mapping");
      requireValid(
        text(node.discriminator.property) && record(node.discriminator.mapping),
      );
    }
    if (node.ref !== undefined) {
      // Only policy exclusions (e.g. an alias cycle) may accompany a 3.0 reference.
      fields(node, "id origin ref", "unsupported");
      requireValid(edges.has(at + "/$ref"));
    }
    for (const [key, child] of Object.entries(node.properties ?? {}))
      requireValid(child === idAt(at + "/properties/" + escape(key)));
    for (const key of ["items", "additionalProperties"])
      if (typeof node[key] === "string")
        requireValid(node[key] === idAt(at + "/" + key));
    for (const key of ["oneOf", "anyOf", "allOf"])
      node[key]?.forEach((child, i) =>
        requireValid(child === idAt(at + "/" + key + "/" + i)),
      );
    schemaEdges(node).forEach(target);
    if (node.unsupported !== undefined)
      requireValid(
        Array.isArray(node.unsupported) && node.unsupported.every(pointer),
      );
    for (const pointer of node.unsupported ?? []) {
      const key = canonicalJson([id, pointer]);
      requireValid(
        (pointer === at || pointer.startsWith(at + "/")) &&
          !exclusions.has(key),
      );
      exclusions.add(key);
    }
    // Check both directions: dropping the edge and its warning must not
    // silently turn the negated declaration into an unrelated schema.
    const negated = Object.hasOwn(schemas, idAt(at + "/not"));
    requireValid(
      negated === (node.unsupported?.includes(at + "/not") ?? false),
    );
    if (negated) negatives.push(at);
  }
  requireValid(
    same(
      notEdges,
      negatives.sort().map((at) => ({ from: idAt(at), to: idAt(at + "/not") })),
    ),
  );
  requireValid(
    Array.isArray(findings) &&
      findings.length <= 256 &&
      Array.isArray(operationFindings) &&
      operationFindings.length <= findings.length,
  );
  const available = new Map();
  for (const finding of findings) {
    fields(finding, "phase severity code origin", "schemaId");
    origin(finding.origin);
    requireValid(
      finding.phase === "normalize" &&
        finding.severity === "warning" &&
        text(finding.code),
    );
    if (finding.schemaId !== undefined) {
      target(finding.schemaId);
      requireValid(
        finding.code === "IR_UNSUPPORTED_KEYWORD" &&
          exclusions.delete(
            canonicalJson([finding.schemaId, finding.origin.pointer]),
          ),
      );
      continue;
    }
    const key = canonicalJson(finding);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  requireValid(exclusions.size === 0);
  const blocked = new Set();
  for (const finding of operationFindings) {
    fields(finding, "operationId diagnostic");
    const key = canonicalJson(finding.diagnostic);
    requireValid(
      available.get(key) > 0 &&
        Object.hasOwn(source.operations, finding.operationId) &&
        finding.diagnostic.code === "IR_UNSUPPORTED_OPERATION" &&
        same(
          finding.diagnostic.origin,
          source.operations[finding.operationId].origin,
        ),
    );
    available.set(key, available.get(key) - 1);
    blocked.add(finding.operationId);
  }
  requireValid([...available.values()].every((count) => count === 0));
  requireValid(same(snapshot.blockedOperations, [...blocked].sort()));
}
