import type {
  Dialect,
  Json,
  Pointer,
  ReferenceEdge,
  ResolvedDocument,
  ResolvedInput,
} from "../internal/contracts.js";

const messages = {
  REF_FORBIDDEN: "Reference location is not permitted.",
  REF_INVALID: "Reference or JSON pointer is invalid.",
  REF_UNSUPPORTED: "Reference context is not supported.",
  REF_UNRESOLVED: "Reference target could not be resolved.",
  REF_TARGET_TYPE: "Reference target does not have the required context.",
  REF_DOCUMENT_CONFLICT: "Document identity has conflicting digests.",
  REF_DOCUMENT_FORMAT: "Reference document format is not supported.",
  REF_DOCUMENT_PARSE: "Reference document could not be decoded.",
  REF_DOCUMENT_VALIDATION:
    "Referenced OpenAPI document failed original-version validation.",
  OAS_DUPLICATE_OPERATION_ID: "Operation ID annotation is not unique.",
  OAS_UNSUPPORTED_DIALECT:
    "Only original Swagger 2.0 documents are supported for import.",
  REF_CYCLE: "Non-schema reference chain contains a cycle.",
  REF_LIMIT: "Reference graph limit exceeded.",
} as const;

export class ResolutionError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "ResolutionError";
  }
}

function fail(code: keyof typeof messages): never {
  throw new ResolutionError(code);
}

type Input = Readonly<{
  resourceId: string;
  dialect: Dialect;
  rootDocumentId: string;
  root: ResolvedDocument;
  limits: Readonly<{ refs: number; nonSchemaHops: number }>;
}>;
type Load = (
  fromDocumentId: string,
  relativePath: string,
) => Readonly<{ documentId: string; document: ResolvedDocument }>;

type RecordNode = { readonly [key: string]: Json };
type RefKind =
  | "Schema"
  | "PathItem"
  | "Parameter"
  | "Response"
  | "RequestBody"
  | "Header"
  | "SecurityScheme";
type Kind =
  | RefKind
  | "Document"
  | "Operation"
  | "MediaType"
  | "Encoding"
  | "Example"
  | "Link";
type Node = {
  kind: Kind | "SwaggerResponseSchema";
  pointer: Pointer;
  value: Json;
};
type DialectLine = "2.0" | "3.0" | "3.1";
type Source = {
  kind: RefKind;
  pointer: Pointer;
  owner: Pointer;
  value: Json;
  mapping?: true;
  swaggerResponseSchema?: true;
};
type Indexed = {
  id: string;
  document: ResolvedDocument;
  nodes: Map<Pointer, Kind | "SwaggerFile">;
  sources: Source[];
};

function object(value: Json | undefined): value is RecordNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function array(value: Json | undefined): value is readonly Json[] {
  return Array.isArray(value);
}

function own(value: RecordNode, key: string): Json | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function join(pointer: Pointer, token: string): Pointer {
  return `${pointer}/${token.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function decode(value: string, code: "REF_INVALID" | "REF_FORBIDDEN") {
  try {
    return decodeURIComponent(value);
  } catch {
    return fail(code);
  }
}

function parseReference(value: Json, mapping: boolean) {
  if (typeof value !== "string") fail("REF_INVALID");
  const hash = value.indexOf("#");
  const rawPath = hash < 0 ? value : value.slice(0, hash);
  const rawFragment = hash < 0 ? "" : value.slice(hash + 1);
  // RFC 3986 fragment = *( pchar / "/" / "?" ); escapes are checked before decoding.
  if (
    /[^A-Za-z0-9._~!$&'()*+,;=:@/?%-]|%(?![0-9A-Fa-f]{2})/u.test(rawFragment)
  ) {
    fail("REF_INVALID");
  }
  const fragment = decode(rawFragment, "REF_INVALID");
  if (fragment && !fragment.startsWith("/")) fail("REF_UNSUPPORTED");
  const tokens = fragment
    ? fragment
        .slice(1)
        .split("/")
        .map((token) => {
          if (/~(?![01])/u.test(token)) fail("REF_INVALID");
          return token.replaceAll("~1", "/").replaceAll("~0", "~");
        })
    : [];
  const path = rawPath
    ? rawPath
        .split("/")
        .map((segment, i, segments) => {
          if (!/^[A-Za-z0-9._~!$&'()*+,;=@%-]+$/u.test(segment))
            fail("REF_FORBIDDEN");
          const decoded = decode(segment, "REF_FORBIDDEN");
          // Do not send a second layer of escapes or a path with URI/drive syntax.
          if (/[\\/:?#%\p{Cc}]/u.test(decoded)) fail("REF_FORBIDDEN");
          if (
            (decoded === "." || decoded === "..") &&
            (segment !== decoded || i === segments.length - 1)
          ) {
            fail("REF_FORBIDDEN");
          }
          return decoded;
        })
        .join("/")
    : "";
  // A bare identifier may be a schema name rather than a relative URI.
  if (mapping && hash < 0 && !rawPath.includes("/")) fail("REF_UNSUPPORTED");
  // With strict ~ escapes, the once-decoded fragment is already a canonical pointer.
  return { path, tokens, pointer: fragment as Pointer };
}

function checkPointer(json: Json, tokens: readonly string[]) {
  let node: Json | undefined = json;
  for (const token of tokens) {
    if (array(node)) {
      if (
        !/^(?:0|[1-9][0-9]*)$/u.test(token) ||
        Number(token) >= node.length ||
        !Object.hasOwn(node, token)
      ) {
        fail("REF_UNRESOLVED");
      }
      node = node[Number(token)];
    } else {
      node = object(node) ? own(node, token) : undefined;
    }
    if (node === undefined) fail("REF_UNRESOLVED");
  }
  return node;
}

const methods = ["get", "put", "post", "delete", "options", "head", "patch"];
const schemaTypes = new Set<Json>([
  "array",
  "boolean",
  "integer",
  "number",
  "object",
  "string",
]);

function standaloneSchemaType(type: Json | undefined, line: DialectLine) {
  if (type === undefined) return false;
  if (schemaTypes.has(type)) return true;
  if (line === "2.0") return type === "file"; // Target placement is checked separately.
  return (
    line === "3.1" &&
    (type === "null" ||
      (array(type) &&
        type.length > 0 &&
        type.every((item) => item === "null" || schemaTypes.has(item)) &&
        new Set(type).size === type.length))
  );
}
const schemaBaseKeywords = [
  "$id",
  "$schema",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef",
  "$recursiveAnchor",
  "$recursiveRef",
  "$vocabulary",
  "id",
];
const schemaMaps31 = ["$defs", "patternProperties", "dependentSchemas"];
const schemaSingles31 = [
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema",
];

// Full documents have known positions. An external fragment document must have
// a recognizable root; generic containers and standalone untyped aliases are
// ambiguous and are not searched. These are classifiers, not OAS validators.
function externalKind(value: Json, line: DialectLine): Kind | undefined {
  if (line === "3.1" && typeof value === "boolean") return "Schema";
  if (!object(value)) return;
  const get = (key: string) => own(value, key);
  if (Object.hasOwn(value, "openapi") || Object.hasOwn(value, "swagger")) {
    const version = get("openapi");
    if (
      (line === "2.0" &&
        get("swagger") === line &&
        !Object.hasOwn(value, "openapi")) ||
      (line !== "2.0" &&
        !Object.hasOwn(value, "swagger") &&
        typeof version === "string" &&
        /^3\.[01]\.[0-9]+$/u.test(version) &&
        version.startsWith(`${line}.`))
    )
      return "Document";
    fail("REF_UNSUPPORTED");
  }
  const candidates: Kind[] = [];
  const type = get("type");
  const schema = get("schema");
  const content = get("content");
  const hasContent = object(content);
  const hasDescription = typeof get("description") === "string";
  const hasRequiredFlag = typeof get("required") === "boolean";
  const named = typeof get("name") === "string";
  const location = get("in");
  const parameter =
    named &&
    (location === "path" ||
      location === "query" ||
      location === "header" ||
      (line === "2.0"
        ? location === "body" || location === "formData"
        : location === "cookie"));
  const apiKey =
    type === "apiKey" &&
    named &&
    (location === "header" ||
      location === "query" ||
      (line !== "2.0" && location === "cookie"));
  if (parameter && (!apiKey || schema !== undefined || hasContent))
    candidates.push("Parameter");
  if (methods.some((method) => object(get(method))))
    candidates.push("PathItem");
  const responseOnly =
    object(get("headers")) ||
    object(get("links")) ||
    (line === "2.0" && (object(schema) || object(get("examples"))));
  const headerStyle =
    typeof get("style") === "string" || typeof get("explode") === "boolean";
  if (
    hasDescription &&
    (responseOnly ||
      (hasContent &&
        Object.keys(content).length > 1 &&
        !hasRequiredFlag &&
        !headerStyle))
  ) {
    candidates.push("Response");
  }
  if (
    line !== "2.0" &&
    hasContent &&
    Object.keys(content).length > 1 &&
    (hasRequiredFlag || !responseOnly) &&
    !headerStyle
  ) {
    // A valid Header has at most one media type. Without distinct evidence,
    // use a typed component position to disambiguate body, response and header.
    candidates.push("RequestBody");
  }
  if (
    line !== "2.0" &&
    !named &&
    ((hasContent && headerStyle) ||
      ((object(schema) || typeof schema === "boolean") &&
        (hasRequiredFlag || headerStyle)))
  ) {
    candidates.push("Header");
  }
  if (
    apiKey ||
    (type === "oauth2" &&
      (line === "2.0"
        ? typeof get("flow") === "string" && object(get("scopes"))
        : object(get("flows")))) ||
    (line === "2.0"
      ? type === "basic"
      : (type === "http" && typeof get("scheme") === "string") ||
        (type === "openIdConnect" &&
          typeof get("openIdConnectUrl") === "string") ||
        (line === "3.1" && type === "mutualTLS"))
  ) {
    candidates.push("SecurityScheme");
  }
  const schemaType = standaloneSchemaType(type, line);
  if (
    (type === undefined || schemaType) &&
    ((!parameter && schemaType) ||
      object(get("properties")) ||
      array(get("required")) ||
      array(get("allOf")) ||
      (object(get("items")) && !parameter) ||
      array(get("enum")) ||
      (line !== "2.0" && (array(get("oneOf")) || array(get("anyOf")))) ||
      (line === "3.1" && schemaMaps31.some((key) => object(get(key)))) ||
      schemaBaseKeywords.some((key) => Object.hasOwn(value, key)))
  )
    candidates.push("Schema");
  return candidates.length === 1 ? candidates[0] : undefined;
}

function indexDocument(
  id: string,
  document: ResolvedDocument,
  line: DialectLine,
  rootKind: Kind,
  pointerWork: { remaining: number },
): Indexed {
  const append = (parent: Pointer, token: string): Pointer => {
    // Charge the whole expanded prefix, including RFC 6901 escapes, before
    // creating it. Shared prefixes are deliberately charged for each append.
    let length = parent.length + 1 + token.length;
    if (length > pointerWork.remaining) fail("REF_LIMIT");
    for (let i = 0; i < token.length; i++) {
      if (token[i] === "~" || token[i] === "/") length++;
    }
    if (length > pointerWork.remaining) fail("REF_LIMIT");
    pointerWork.remaining -= length;
    return join(parent, token);
  };
  const nodes: Indexed["nodes"] = new Map();
  const sources: Source[] = [];
  const pending: Node[] = [
    { kind: rootKind, pointer: "", value: document.json },
  ];
  for (const { kind: position, pointer, value } of pending) {
    const swaggerResponseSchema = position === "SwaggerResponseSchema";
    const kind = swaggerResponseSchema ? "Schema" : position;
    if (!object(value)) {
      if (kind === "Schema" && line === "3.1" && typeof value === "boolean") {
        nodes.set(pointer, kind);
      }
      continue;
    }
    const get = (key: string) => own(value, key);
    // Swagger's File Schema is a response-only terminal, not a general schema.
    const swaggerFile =
      kind === "Schema" && line === "2.0" && get("type") === "file";
    if (swaggerFile && !swaggerResponseSchema && pointer !== "")
      fail("REF_TARGET_TYPE");
    nodes.set(pointer, swaggerFile ? "SwaggerFile" : kind);
    const slot = (key: string, child: Node["kind"]) => {
      const entry = get(key);
      if (entry !== undefined)
        pending.push({
          kind: child,
          pointer: append(pointer, key),
          value: entry,
        });
    };
    const entries = (
      key: string,
      child: Kind,
      accept: (key: string) => boolean = () => true,
      container = value,
      parent = pointer,
    ) => {
      const map = own(container, key);
      if (!object(map)) return;
      const at = append(parent, key);
      for (const name of Object.keys(map).sort(compare)) {
        if (accept(name))
          pending.push({
            kind: child,
            pointer: append(at, name),
            value: map[name],
          });
      }
    };
    const list = (key: string, child: Kind) => {
      const items = get(key);
      if (!array(items)) return;
      const at = append(pointer, key);
      items.forEach((entry, i) =>
        pending.push({
          kind: child,
          pointer: append(at, String(i)),
          value: entry,
        }),
      );
    };
    const rejectEntries = (key: string, container = value) => {
      const map = own(container, key);
      if (object(map) && Object.keys(map).length) fail("REF_UNSUPPORTED");
    };

    switch (kind) {
      case "Document": {
        if (line === "3.1") {
          const dialect = get("jsonSchemaDialect");
          if (
            dialect !== undefined &&
            dialect !== "https://spec.openapis.org/oas/3.1/dialect/base"
          ) {
            fail("REF_UNSUPPORTED");
          }
          rejectEntries("webhooks");
        }
        entries("paths", "PathItem", (key) => key.startsWith("/"));
        if (line === "2.0") {
          entries("definitions", "Schema");
          entries("parameters", "Parameter");
          entries("responses", "Response");
          entries("securityDefinitions", "SecurityScheme");
        } else {
          const components = get("components");
          if (object(components)) {
            const at = append(pointer, "components");
            for (const [key, child] of [
              ["schemas", "Schema"],
              ["parameters", "Parameter"],
              ["responses", "Response"],
              ["requestBodies", "RequestBody"],
              ["headers", "Header"],
              ["securitySchemes", "SecurityScheme"],
              ["examples", "Example"],
              ["links", "Link"],
            ] as const)
              entries(key, child, undefined, components, at);
            if (line === "3.1")
              entries("pathItems", "PathItem", undefined, components, at);
            rejectEntries("callbacks", components);
          }
        }
        continue;
      }
      case "Operation":
        list("parameters", "Parameter");
        entries("responses", "Response", (key) => !key.startsWith("x-"));
        if (line !== "2.0") {
          slot("requestBody", "RequestBody");
          rejectEntries("callbacks");
        }
        continue;
      case "MediaType":
        slot("schema", "Schema");
        entries("encoding", "Encoding");
        entries("examples", "Example");
        continue;
      case "Encoding":
        entries("headers", "Header");
        continue;
      case "Example":
      case "Link":
        if (
          Object.hasOwn(value, "$ref") ||
          (kind === "Link" && Object.hasOwn(value, "operationRef"))
        ) {
          fail("REF_UNSUPPORTED");
        }
        continue;
    }

    const ref = get("$ref");
    if (ref !== undefined) {
      if (kind !== "Schema" || line !== "3.1") {
        for (const key of Object.keys(value)) {
          if (
            key !== "$ref" &&
            !(
              line === "3.1" &&
              kind !== "PathItem" &&
              (key === "summary" || key === "description")
            )
          )
            fail("REF_UNSUPPORTED");
        }
      }
      sources.push({
        kind,
        pointer: append(pointer, "$ref"),
        owner: pointer,
        value: ref,
        ...(swaggerResponseSchema && { swaggerResponseSchema }),
      });
    }
    switch (kind) {
      case "Schema": {
        if (schemaBaseKeywords.some((key) => Object.hasOwn(value, key)))
          fail("REF_UNSUPPORTED");
        if (swaggerFile) break;
        entries("properties", "Schema");
        list("allOf", "Schema");
        slot("items", "Schema");
        if (line === "3.1" || object(get("additionalProperties")))
          slot("additionalProperties", "Schema");
        if (line === "3.1") {
          // Legacy draft locations have not been admitted to the reference grammar.
          if (
            Object.hasOwn(value, "definitions") ||
            Object.hasOwn(value, "dependencies") ||
            Object.hasOwn(value, "additionalItems") ||
            array(get("items"))
          )
            fail("REF_UNSUPPORTED");
          for (const key of schemaMaps31) entries(key, "Schema");
          for (const key of schemaSingles31) slot(key, "Schema");
          list("prefixItems", "Schema");
        }
        if (line !== "2.0") {
          list("anyOf", "Schema");
          list("oneOf", "Schema");
          slot("not", "Schema");
          const discriminator = get("discriminator");
          const mapping = object(discriminator)
            ? own(discriminator, "mapping")
            : undefined;
          if (object(mapping)) {
            const at = append(append(pointer, "discriminator"), "mapping");
            for (const key of Object.keys(mapping).sort(compare)) {
              sources.push({
                kind,
                pointer: append(at, key),
                owner: pointer,
                value: mapping[key],
                mapping: true,
              });
            }
          }
        }
        break;
      }
      case "PathItem":
        for (const method of methods) slot(method, "Operation");
        if (line !== "2.0" && Object.hasOwn(value, "trace"))
          fail("REF_UNSUPPORTED");
        list("parameters", "Parameter");
        break;
      case "Parameter":
      case "Header":
      case "RequestBody":
      case "Response":
        if (line === "2.0") {
          if (kind === "Response") slot("schema", "SwaggerResponseSchema");
          if (kind === "Parameter" && get("in") === "body")
            slot("schema", "Schema");
        } else {
          if (kind === "Parameter" || kind === "Header") {
            slot("schema", "Schema");
            entries("examples", "Example");
          }
          entries("content", "MediaType");
        }
        if (kind === "Response") {
          entries("headers", "Header");
          if (line !== "2.0") entries("links", "Link");
        }
        break;
    }
  }
  return { id, document, nodes, sources };
}

function checkChains(aliases: ReadonlyMap<string, string>, limit: number) {
  const checked = new Map<string, number>();
  for (const start of aliases.keys()) {
    const visiting = new Set<string>();
    let current = start;
    while (aliases.has(current) && !checked.has(current)) {
      if (visiting.has(current)) fail("REF_CYCLE");
      visiting.add(current);
      if (visiting.size > limit) fail("REF_LIMIT");
      current = aliases.get(current)!;
    }
    let hops = (checked.get(current) ?? 0) + visiting.size;
    if (hops > limit) fail("REF_LIMIT");
    for (const link of visiting) checked.set(link, hops--);
  }
}

function locationKey(documentId: string, pointer: Pointer): string {
  return JSON.stringify([documentId, pointer]);
}

function pointerTokens(pointer: Pointer): string[] {
  return pointer === ""
    ? []
    : pointer
        .slice(1)
        .split("/")
        .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function checkOperationIds(
  indexed: ReadonlyMap<string, Indexed>,
  aliases: ReadonlyMap<string, string>,
) {
  const terminalIds = new Map<string, readonly string[]>();
  for (const doc of indexed.values()) {
    const root = doc.document.json;
    if (doc.nodes.get("") !== "Document" || !object(root)) continue;
    const paths = own(root, "paths");
    if (!object(paths)) continue;
    const ids = new Set<string>();
    for (const path of Object.keys(paths).sort(compare)) {
      if (!path.startsWith("/")) continue;
      let item = own(paths, path);
      const start = locationKey(doc.id, join("/paths", path));
      let end = start;
      // All non-schema chains have already passed cycle and hop checks.
      while (aliases.has(end)) end = aliases.get(end)!;
      let annotations = terminalIds.get(end);
      if (!annotations) {
        if (end !== start) {
          const [documentId, pointer] = JSON.parse(end) as [string, Pointer];
          item = checkPointer(
            indexed.get(documentId)!.document.json,
            pointerTokens(pointer),
          );
        }
        const found: string[] = [];
        if (object(item)) {
          for (const method of methods) {
            const operation = own(item, method);
            const id = object(operation)
              ? own(operation, "operationId")
              : undefined;
            if (typeof id === "string") found.push(id);
          }
        }
        terminalIds.set(end, found);
        annotations = found;
      }
      // A shared terminal is inspected once but counts once per effective path.
      for (const id of annotations) {
        if (ids.has(id)) fail("OAS_DUPLICATE_OPERATION_ID");
        ids.add(id);
      }
    }
  }
}

/**
 * Indexes ref-bearing positions, including reusable nodes, in each admitted
 * document. External documents are same-line OpenAPI documents or recognizable
 * standalone nodes; arbitrary containers and ambiguous standalone shapes are not
 * inferred. Anchors, rebasing, and references in deferred OpenAPI contexts fail
 * closed. Walking a schema keyword does not imply support for its semantics.
 *
 * The caller must supply bounded, finite, original-version-validated data and
 * a grant-enforcing loader (including lexical and canonical path containment,
 * even for `../`). This graph does not perform I/O, validate whole documents,
 * or dereference nodes.
 */
export function resolveGraph(input: Input, load: Load): ResolvedInput {
  const { resourceId, dialect, rootDocumentId, root, limits } = input;
  const within = (n: number, cap: number) =>
    Number.isSafeInteger(n) && n >= 0 && n <= cap;
  if (!within(limits.refs, 10_000) || !within(limits.nonSchemaHops, 64))
    fail("REF_LIMIT");

  const line: DialectLine =
    dialect === "2.0" ? dialect : dialect.startsWith("3.0.") ? "3.0" : "3.1";
  const indexed = new Map<string, Indexed>();

  // Reuse the 8 MiB aggregate input ceiling numerically, in UTF-16 units of
  // expanded pointer work rather than input bytes or measured heap usage.
  const pointerWork = { remaining: 8 * 1024 * 1024 };
  const initial = indexDocument(
    rootDocumentId,
    root,
    line,
    "Document",
    pointerWork,
  );
  indexed.set(rootDocumentId, initial);
  const refs: ReferenceEdge[] = [];
  const aliases = new Map<string, string>();

  // Map iteration also visits documents inserted by a transitive reference.
  for (const from of indexed.values()) {
    const paths = new Map<string, Indexed>();

    for (const source of from.sources) {
      if (refs.length >= limits.refs) fail("REF_LIMIT");
      const { path, tokens, pointer } = parseReference(
        source.value,
        source.mapping === true,
      );
      let to = from;
      if (path) {
        const cached = paths.get(path);
        if (cached) {
          to = cached;
        } else {
          let loaded: ReturnType<Load>;
          try {
            loaded = load(from.id, path);
          } catch (error) {
            if (error instanceof ResolutionError) throw error;
            fail("REF_UNRESOLVED");
          }
          const known = indexed.get(loaded.documentId);
          if (known) {
            if (known.document.rawDigest !== loaded.document.rawDigest)
              fail("REF_DOCUMENT_CONFLICT");
            to = known;
          } else {
            if (indexed.size >= 32) fail("REF_LIMIT");
            const kind = externalKind(loaded.document.json, line);
            if (!kind) fail("REF_TARGET_TYPE");
            to = indexDocument(
              loaded.documentId,
              loaded.document,
              line,
              kind,
              pointerWork,
            );
            indexed.set(to.id, to);
          }
          paths.set(path, to);
        }
      }
      checkPointer(to.document.json, tokens);
      const targetKind = to.nodes.get(pointer);
      if (
        targetKind !== source.kind &&
        !(targetKind === "SwaggerFile" && source.swaggerResponseSchema)
      ) {
        fail("REF_TARGET_TYPE");
      }
      refs.push({
        fromDocumentId: from.id,
        fromPointer: source.pointer,
        toDocumentId: to.id,
        toPointer: pointer,
      });
      if (source.kind !== "Schema")
        aliases.set(
          locationKey(from.id, source.owner),
          locationKey(to.id, pointer),
        );
    }
  }
  checkChains(aliases, limits.nonSchemaHops);
  checkOperationIds(indexed, aliases);
  const documents = Object.fromEntries(
    [...indexed.keys()]
      .sort(compare)
      .map((id) => [id, indexed.get(id)!.document]),
  );
  refs.sort(
    (a, b) =>
      compare(a.fromDocumentId, b.fromDocumentId) ||
      compare(a.fromPointer, b.fromPointer),
  );
  return { resourceId, dialect, rootDocumentId, documents, refs };
}
