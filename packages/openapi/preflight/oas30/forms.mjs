// A grammar walk, not a resolver: never follow an edge or infer a target kind.
// Unlike resolveGraph this must inspect callbacks, aliases and unused entries
// without requiring graph correctness or selected-operation support.
const components = {
  schemas: "schema",
  responses: "response",
  parameters: "parameter",
  examples: "example",
  requestBodies: "body",
  headers: "parameter",
  securitySchemes: "security",
  links: "link",
  callbacks: "callback",
};
const methods = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];
const componentName = /^[a-zA-Z0-9.\-_]+$/u;
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function fragment(value) {
  if (
    typeof value !== "string" ||
    !value.startsWith("#") ||
    /[^A-Za-z0-9._~!$&'()*+,;=:@/?%-]/u.test(value.slice(1))
  )
    return;
  try {
    const pointer = decodeURIComponent(value.slice(1));
    if (
      (pointer === "" || pointer.startsWith("/")) &&
      !/~(?![01])/u.test(pointer)
    )
      return pointer;
  } catch {
    return;
  }
}

export function validForms(document, collect) {
  if (!object(document)) return false;
  let remaining = 8 * 1024 ** 2;
  let edges = 10000;
  // Structural-only callers (including the worker) need lengths, not strings.
  function prefix(parent, key) {
    let size = (collect ? parent.length : parent) + 1 + key.length;
    for (const char of key) if (char === "/" || char === "~") size++;
    remaining -= size;
    if (collect && remaining >= 0)
      return `${parent}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    return size;
  }
  function visit(kind, node, at, owner, name) {
    if (remaining < 0) return false;
    if (kind === "reference" || kind === "mappingValue") {
      if (--edges < 0 || typeof node !== "string") return false;
      if (kind === "mappingValue" && componentName.test(node)) {
        collect?.edge(at, `/components/schemas/${node}`, {
          mapping: owner,
          name,
        });
        return true;
      }
      const pointer = fragment(node);
      if (pointer === undefined) return false;
      collect?.edge(at, pointer, {
        alias: kind === "reference" ? owner : undefined,
      });
      return true;
    }
    if (!object(node)) return true; // Container types are checked by the schema.
    if (collect && kind === "schema")
      collect.schema(at, Object.hasOwn(node, "not"));
    if (
      collect &&
      ["response", "body", "parameter", "encoding"].includes(kind) &&
      !Object.hasOwn(node, "$ref")
    )
      collect.transport(at, kind, node);
    const slot = (key, child) =>
      !Object.hasOwn(node, key) ||
      visit(
        child,
        node[key],
        prefix(at, key),
        key === "$ref" && kind !== "schema" ? node : undefined,
      );
    function entries(key, child, accept = () => true) {
      const values = node[key];
      if (!object(values) && !Array.isArray(values)) return true;
      const base = prefix(at, key);
      if (remaining < 0) return false;
      for (const name in values) {
        if (!Object.hasOwn(values, name) || !accept(name)) continue;
        if (!visit(child, values[name], prefix(base, name), values, name))
          return false;
      }
      return true;
    }
    if (kind === "document")
      return (
        entries("paths", "path", (key) => key.startsWith("/")) &&
        slot("components", "components")
      );
    if (kind === "components")
      return Object.entries(components).every(
        ([key, child]) =>
          !object(node[key]) ||
          (Object.keys(node[key]).every((name) => componentName.test(name)) &&
            entries(key, child)),
      );
    if (kind === "path")
      return (
        slot("$ref", "reference") &&
        entries("parameters", "parameter") &&
        methods.every((key) => slot(key, "operation"))
      );
    if (kind === "operation")
      return (
        entries("parameters", "parameter") &&
        slot("requestBody", "body") &&
        entries("responses", "response", (name) => !name.startsWith("x-")) &&
        entries("callbacks", "callback")
      );
    if (kind === "media")
      return (
        slot("schema", "schema") &&
        entries("examples", "example") &&
        entries("encoding", "encoding")
      );
    if (kind === "encoding") return entries("headers", "parameter");
    if (kind === "discriminator") return entries("mapping", "mappingValue");
    // A Callback map may itself have a Path Item named "$ref".
    if (
      kind === "callback" &&
      (!Object.hasOwn(node, "$ref") || object(node.$ref))
    )
      return Object.keys(node).every(
        (key) => key.startsWith("x-") || slot(key, "path"),
      );
    // Only the remaining typed alternatives admit Reference Objects. In
    // particular, never inspect arbitrary example, default or extension data.
    if (Object.hasOwn(node, "$ref"))
      return Object.keys(node).length === 1 && slot("$ref", "reference");
    switch (kind) {
      case "schema":
        return (
          slot("discriminator", "discriminator") &&
          entries("properties", "schema") &&
          ["items", "not", "additionalProperties"].every((key) =>
            slot(key, "schema"),
          ) &&
          ["oneOf", "allOf", "anyOf"].every((key) => entries(key, "schema"))
        );
      case "response":
        return (
          entries("headers", "parameter") &&
          entries("links", "link") &&
          entries("content", "media")
        );
      case "parameter":
        return (
          slot("schema", "schema") &&
          entries("examples", "example") &&
          entries("content", "media")
        );
      case "body":
        return entries("content", "media");
      case "link":
        return slot("operationRef", "reference");
      case "example":
      case "security":
        return true;
      default:
        return false;
    }
  }
  return visit("document", document, collect ? "" : 0) && remaining >= 0;
}
