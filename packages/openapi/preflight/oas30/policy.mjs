// Private S8-03 restrictions on a successful normalize result. Keep the
// normalizer's transport findings (including content parameters, links,
// serialization flags and header options) and its symbolic schema graph.
const primitives = new Set(["string", "boolean", "integer", "number"]);
const methods = new Set(["GET", "POST", "PUT", "PATCH"]);
const keywords = {
  string: ["minLength", "maxLength", "pattern"],
  number: [
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
  ],
  array: ["items", "minItems", "maxItems", "uniqueItems"],
  object: [
    "properties",
    "required",
    "additionalProperties",
    "minProperties",
    "maxProperties",
  ],
};

function matches(type, value, nullable) {
  if (value === null) return nullable;
  if (type === "integer") return Number.isInteger(value);
  if (Array.isArray(value)) return type === "array";
  return typeof value === type;
}

function checkSchema(node, raw, block, invalid) {
  const { type, nullable = false } = raw;
  if (node.ref !== undefined) return;
  if (!type) block();
  if (Object.hasOwn(raw, "x-nullable")) block("x-nullable");
  for (const key of [
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "discriminator",
    "default",
  ]) {
    if (Object.hasOwn(raw, key)) block(key);
  }
  if (raw.readOnly) block("readOnly");
  if (raw.writeOnly) block("writeOnly");
  if (typeof node.additionalProperties === "string")
    block("additionalProperties");
  if (raw.required?.some((name) => !Object.hasOwn(raw.properties ?? {}, name)))
    block("required");
  if (
    raw.format !== undefined &&
    !(
      type === "string" &&
      (raw.format === "date" || raw.format === "date-time")
    ) &&
    !(type === "integer" && raw.format === "int32")
  )
    block("format");
  if (
    raw.enum &&
    (!primitives.has(type) ||
      raw.enum.includes(null) !== nullable ||
      raw.enum.some((value) => !matches(type, value, nullable)))
  )
    block("enum");
  if (
    type &&
    Object.hasOwn(raw, "default") &&
    !matches(type, raw.default, nullable)
  )
    invalid("default");

  for (const [kind, names] of Object.entries(keywords)) {
    if (kind === type || (kind === "number" && type === "integer")) continue;
    for (const key of names) if (Object.hasOwn(raw, key)) block(key);
  }
  for (const [min, max] of [
    ["minLength", "maxLength"],
    ["minItems", "maxItems"],
    ["minProperties", "maxProperties"],
    ["minimum", "maximum"],
  ]) {
    if (raw[min] > raw[max]) invalid(max);
  }
  if (
    raw.minimum !== undefined &&
    raw.minimum === raw.maximum &&
    (raw.exclusiveMinimum || raw.exclusiveMaximum)
  )
    invalid("maximum");
  for (const [flag, bound] of [
    ["exclusiveMinimum", "minimum"],
    ["exclusiveMaximum", "maximum"],
  ]) {
    if (raw[flag] !== undefined && raw[bound] === undefined) invalid(flag);
  }
}

// Resolve only the terminal wire shape, not the schema tree. A pure alias
// cycle never reaches a property or an array item, even if it has a name.
function terminals(schemas, block) {
  const cache = new Map();
  for (const start of Object.values(schemas)) {
    let node = start;
    const path = new Set();
    while (node.ref !== undefined && !cache.has(node)) {
      if (path.has(node)) {
        let member = node;
        do {
          block(member, "$ref");
          member = schemas[member.ref];
        } while (member !== node);
        break;
      }
      path.add(node);
      node = schemas[node.ref];
    }
    const target = cache.get(node) ?? node;
    for (const alias of path) cache.set(alias, target);
  }
  return (id) => cache.get(schemas[id]) ?? schemas[id];
}

// Remove named component vertices. Any remaining back edge in the supported
// graph is anonymous recursion. Composition and schema-valued extras already
// block selection independently. Use an explicit stack for long ref chains.
function checkAnonymousCycles(schemas, block) {
  const active = new Set();
  const done = new Set();
  for (const start of Object.values(schemas)) {
    const stack = [start];
    while (stack.length) {
      const node = stack.at(-1);
      if (
        done.has(node) ||
        /^\/components\/schemas\/[^/]+$/u.test(node.origin.pointer)
      ) {
        stack.pop();
        continue;
      }
      if (active.has(node)) {
        active.delete(node);
        done.add(node);
        stack.pop();
        continue;
      }
      active.add(node);
      for (const id of [
        node.ref,
        node.items,
        ...Object.values(node.properties ?? {}),
      ]) {
        if (id === undefined) continue;
        const next = schemas[id];
        if (active.has(next))
          block(
            node,
            node.ref ? "$ref" : node.items === id ? "items" : "properties",
          );
        else stack.push(next);
      }
    }
  }
}

function jsonBody(media) {
  return (
    media.length === 1 &&
    media[0].contentType === "application/json" &&
    media[0].schema !== undefined &&
    media[0].encoding === undefined
  );
}

function checkOperation(operation, terminal, block) {
  const scalar = (node) =>
    node.types?.length === 1 && primitives.has(node.types[0]);
  if (
    !methods.has(operation.method) ||
    (operation.method === "GET" && operation.request)
  )
    block("The method or request body is outside the types-only profile.");
  if (
    operation.parameters.some((parameter) => {
      if (parameter.in !== "path" && parameter.in !== "query") return true;
      const node = terminal(parameter.schema);
      return (
        !scalar(node) &&
        !(
          parameter.in === "query" &&
          node.types?.length === 1 &&
          node.types[0] === "array" &&
          node.items &&
          scalar(terminal(node.items))
        )
      );
    })
  )
    block(
      "Inputs require non-null path or query scalars or flat query arrays.",
    );
  if (operation.request && !jsonBody(operation.request.media))
    block("A request requires one application/json schema without encoding.");
  let successes = 0;
  for (const response of operation.responses) {
    if (response.status === "200" || response.status === "201") successes++;
    else if (!/^[45][0-9]{2}$/u.test(response.status))
      block("Only exact success and error statuses are supported.");
    if (!jsonBody(response.media))
      block(
        "A response requires one application/json schema without encoding.",
      );
    if (
      Object.entries(response.headers).some(
        ([name, id]) =>
          name.toLowerCase() === "content-type" || !scalar(terminal(id)),
      )
    )
      block("Response headers require ordinary non-null scalar declarations.");
  }
  if (successes !== 1) block("Exactly one 200 or 201 response is required.");
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function order(a, b) {
  return (
    compare(a.origin.pointer, b.origin.pointer) ||
    compare(a.code, b.code) ||
    compare(a.message, b.message) ||
    compare(a.schemaId ?? "", b.schemaId ?? "")
  );
}

export function applyPolicy(resolved, result) {
  const { catalog, operationFindings } = result.value;
  const { schemas, sources } = catalog;
  const root = resolved.documents[resolved.rootDocumentId].json;
  const { diagnostics } = result;
  const block = (node, key) => {
    const pointer =
      key === undefined ? node.origin.pointer : node.origin.pointer + "/" + key;
    const unsupported = (node.unsupported ??= []);
    if (unsupported.includes(pointer)) return;
    unsupported.push(pointer);
    diagnostics.push({
      phase: "normalize",
      severity: "warning",
      code: "IR_UNSUPPORTED_KEYWORD",
      origin: { ...node.origin, pointer },
      schemaId: node.id,
      message: "A schema feature is outside the types-only profile.",
    });
  };
  let remaining = 8 * 1024 ** 2;
  for (const node of Object.values(schemas)) {
    remaining -= node.origin.pointer.length;
    if (remaining < 0)
      return {
        ok: false,
        diagnostics: [
          {
            phase: "normalize",
            severity: "error",
            code: "IR_LIMIT",
            message: "Schema pointer work exceeds the normalization limit.",
            origin: node.origin,
          },
        ],
      };
    // Use canonical declaration pointers, not reference strings or a search
    // for keyword-like keys inside example, enum or extension payloads.
    let raw = root;
    for (const token of node.origin.pointer.slice(1).split("/"))
      raw = raw[token.replaceAll("~1", "/").replaceAll("~0", "~")];
    const errors = [];
    checkSchema(
      node,
      raw,
      (key) => block(node, key),
      (key) => errors.push(key),
    );
    if (errors.length)
      return {
        ok: false,
        diagnostics: [
          {
            phase: "normalize",
            severity: "error",
            code: "IR_INVALID_STRUCTURE",
            message:
              "A schema declaration has inconsistent bounds or an invalid default type.",
            origin: {
              ...node.origin,
              pointer: node.origin.pointer + "/" + errors[0],
            },
            schemaId: node.id,
          },
        ],
      };
  }
  const terminal = terminals(schemas, block);
  checkAnonymousCycles(schemas, block);
  for (const node of Object.values(schemas)) node.unsupported?.sort();
  for (const operation of Object.values(
    sources[resolved.resourceId].operations,
  )) {
    const messages = new Set();
    checkOperation(operation, terminal, (message) => messages.add(message));
    for (const message of messages) {
      const diagnostic = {
        phase: "normalize",
        severity: "warning",
        code: "IR_UNSUPPORTED_OPERATION",
        origin: operation.origin,
        message,
      };
      operationFindings.push({ operationId: operation.id, diagnostic });
      diagnostics.push(diagnostic);
    }
  }
  operationFindings.sort(
    (a, b) =>
      order(a.diagnostic, b.diagnostic) ||
      compare(a.operationId, b.operationId),
  );
  diagnostics.sort(order);
  return result;
}
