import type {
  ContractIR,
  ExposedContract,
  Media,
  Parameter,
  SourceOperation,
} from "@frontspan/core";
import { sha256 } from "../internal/digest.mjs";
import { canonicalJson, semanticSchema } from "../plan/canonical.js";
import { schemaEdges } from "../types/plan-index.js";
import { compare } from "../types/syntax.js";

/** Proof supplied by the effective-policy/validator integration, never inferred from Swagger. */
export type DirectServiceAdmission = Readonly<{
  inputDigest: string;
  operationDigest: string;
  policyDigest: string;
  policyRef: string;
  access: "public-direct";
  source: Readonly<{
    resourceId: string;
    operationId: string;
    method: "GET" | "POST";
    path: string;
    swaggerBasePath: "/";
  }>;
  mandatoryChecks: "input-and-json-data" | "input";
}>;

/** The current trusted policy fingerprint is supplied independently of any saved proofs. */
export type DirectServiceAuthority = Readonly<{
  policyDigest: string;
  admissions: ReadonlyMap<string, DirectServiceAdmission>;
}>;

type Success =
  | Readonly<{ kind: "json"; status: 200 | 201 }>
  | Readonly<{ kind: "empty"; status: 204 }>;

export type DirectOperation =
  | Readonly<{
      method: "GET" | "POST";
      path: string;
      query: string[];
      success: Extract<Success, { kind: "json" }>;
    }>
  | Readonly<{
      method: "POST";
      path: string;
      query: string[];
      success: Extract<Success, { kind: "empty" }>;
    }>;

const token = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/u;
const parameterName = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/u;
const blockedNames = new Set(["__proto__", "constructor", "prototype"]);
const plainJson =
  /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/iu;

function jsonSchema(media: readonly Media[]): string | undefined {
  const entry = media[0];
  if (
    media.length !== 1 ||
    !entry ||
    !plainJson.test(entry.contentType) ||
    entry.encoding !== undefined
  )
    return;
  return entry.schema;
}

function sourceOperation(
  ir: Readonly<ContractIR>,
  endpoint: ExposedContract,
): SourceOperation | undefined {
  const { resourceId, operationId } = endpoint.source;
  const matches = Object.values(ir.sources).flatMap((source) =>
    source.resourceId === resourceId &&
    Object.hasOwn(source.operations, operationId)
      ? [source.operations[operationId]!]
      : [],
  );
  const operation = matches[0];
  if (
    matches.length === 1 &&
    operation?.id === operationId &&
    operation.security.every(
      (alternative) => Object.keys(alternative).length === 0,
    )
  )
    return operation;
}

function operationEvidence(
  ir: Readonly<ContractIR>,
  endpoint: ExposedContract,
) {
  const source = sourceOperation(ir, endpoint);
  if (!source) return;
  const document = Object.values(ir.sources).find(
    ({ resourceId, operations }) =>
      resourceId === endpoint.source.resourceId &&
      Object.hasOwn(operations, endpoint.source.operationId),
  )!;
  const edges = [
    ...endpoint.parameters.map(({ schema }) => schema),
    ...[
      ...(endpoint.request?.media ?? []),
      ...endpoint.success.flatMap(({ media }) => media),
    ].flatMap(({ schema }) => (schema === undefined ? [] : [schema])),
  ];
  const ids = new Set<string>();
  for (let id = edges.pop(); id !== undefined; id = edges.pop()) {
    if (ids.has(id)) continue;
    if (!Object.hasOwn(ir.schemas, id)) return;
    ids.add(id);
    for (const referenced of schemaEdges(ir.schemas[id]!))
      edges.push(referenced);
  }
  const schemas = [...ids].sort(compare).map((id) => ir.schemas[id]!);
  try {
    return {
      exactPrecision: !schemas.some(({ format }) => format === "int64"),
      digest: sha256(
        canonicalJson({
          version: 1,
          endpoint: {
            ...endpoint,
            parameters: endpoint.parameters
              .map(parameterIdentity)
              .sort(compare),
          },
          source: {
            documentDigest: document.documentDigest,
            resourceId: document.resourceId,
            id: source.id,
            method: source.method,
            path: source.path,
            security: source.security,
            request: source.request,
            responses: source.responses,
            parameters: source.parameters.map(parameterIdentity).sort(compare),
          },
          schemas: schemas.map(semanticSchema),
        }),
      ),
    };
  } catch {
    return;
  }
}

/** Identifies the current operation evidence; a digest never grants policy admission. */
export function directOperationDigest(
  ir: Readonly<ContractIR>,
  endpoint: ExposedContract,
): string | undefined {
  return operationEvidence(ir, endpoint)?.digest;
}

function scalar(ir: Readonly<ContractIR>, id: string): boolean {
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(id) || !Object.hasOwn(ir.schemas, id)) return false;
    seen.add(id);
    const node = ir.schemas[id]!;
    if (
      node.unsupported?.length ||
      node.readOnly ||
      node.writeOnly ||
      node.format === "binary" ||
      node.booleanSchema !== undefined ||
      node.allOf ||
      node.anyOf ||
      node.oneOf ||
      node.discriminator ||
      node.properties ||
      node.required ||
      node.additionalProperties !== undefined ||
      node.items ||
      node.prefixItems
    )
      return false;
    if (node.ref === undefined) {
      // The wire encoding cannot distinguish explicit null from the string
      // "null". Admit only single non-null types; full policy/precision and
      // schema validation still require an affirmative trusted admission.
      return (
        node.types?.length === 1 &&
        ["string", "number", "integer", "boolean"].includes(node.types[0]!)
      );
    }
    if (
      node.types ||
      node.enum ||
      Object.hasOwn(node, "const") ||
      node.constraints ||
      node.format
    )
      return false;
    id = node.ref;
  }
}

const parameterIdentity = (p: Parameter): string =>
  JSON.stringify([
    p.in,
    p.name,
    p.required,
    p.schema,
    p.style,
    p.explode,
    p.allowReserved,
  ]);

function parameterPlan(
  ir: Readonly<ContractIR>,
  path: string,
  exposed: readonly Parameter[],
  original: readonly Parameter[],
): string[] | undefined {
  if (exposed.length !== original.length) return;
  const expected = original.map(parameterIdentity).sort(compare);
  if (
    !exposed
      .map(parameterIdentity)
      .sort(compare)
      .every((id, index) => id === expected[index])
  )
    return;
  const pathNames = new Set<string>();
  const queryNames = new Set<string>();
  for (const p of exposed) {
    if (
      p.name.length > 8192 ||
      !parameterName.test(p.name) ||
      blockedNames.has(p.name) ||
      p.allowReserved ||
      !scalar(ir, p.schema)
    )
      return;
    if (p.in === "path") {
      if (
        !p.required ||
        p.style !== "simple" ||
        p.explode ||
        pathNames.has(p.name)
      )
        return;
      pathNames.add(p.name);
    } else if (p.in === "query") {
      if (p.style !== "form" || queryNames.has(p.name)) return;
      queryNames.add(p.name);
    } else return;
  }
  // The runtime also counts the actual reviewed origin at binding time.
  if (!path.startsWith("/") || path.length + "https://a".length > 8192) return;
  if (path !== "/") {
    for (const segment of path.slice(1).split("/")) {
      if (segment.startsWith("{") && segment.endsWith("}")) {
        if (!pathNames.delete(segment.slice(1, -1))) return;
      } else if (!token.test(segment) || segment === "." || segment === "..")
        return;
    }
  }
  return pathNames.size === 0 && queryNames.size <= 8192
    ? [...queryNames].sort(compare)
    : undefined;
}

export function admitDirectOperation(
  ir: Readonly<ContractIR>,
  endpoint: ExposedContract,
  inputDigest: string,
  authority: DirectServiceAuthority,
): DirectOperation | undefined {
  const admission = authority.admissions.get(endpoint.id);
  if (
    admission?.access !== "public-direct" ||
    !/^sha256:[0-9a-f]{64}$/u.test(authority.policyDigest) ||
    admission.policyDigest !== authority.policyDigest ||
    admission.policyRef !== endpoint.policyRef ||
    admission.inputDigest !== inputDigest ||
    endpoint.execution.mode !== "direct" ||
    (endpoint.responseMapping !== undefined &&
      (Object.keys(endpoint.responseMapping).length !== 1 ||
        endpoint.responseMapping.data !== ""))
  )
    return;
  const evidence = operationEvidence(ir, endpoint);
  if (
    !evidence?.exactPrecision ||
    evidence.digest !== admission.operationDigest
  )
    return;
  const source = sourceOperation(ir, endpoint);
  if (!source || (source.method !== "GET" && source.method !== "POST")) return;
  const { method, path } = source;
  if (
    admission.source.resourceId !== endpoint.source.resourceId ||
    admission.source.operationId !== endpoint.source.operationId ||
    admission.source.method !== method ||
    // SourceOperation does not carry Swagger basePath. Omission is not proof of root.
    admission.source.swaggerBasePath !== "/" ||
    admission.source.path !== path
  )
    return;
  const query = parameterPlan(ir, path, endpoint.parameters, source.parameters);
  if (query === undefined) return;
  if (method === "GET") {
    if (endpoint.request || source.request) return;
  } else {
    if (!endpoint.request?.required || !source.request?.required) return;
    const body = jsonSchema(endpoint.request.media);
    if (
      body === undefined ||
      jsonSchema(source.request.media) !== body ||
      !Object.hasOwn(ir.schemas, body)
    )
      return;
  }
  const response = endpoint.success[0];
  if (
    endpoint.success.length !== 1 ||
    !response ||
    Object.keys(response.headers).length
  )
    return;
  const original = source.responses.filter(({ status }) =>
    /^2(?:[0-9]{2}|xx)$/iu.test(status),
  );
  if (
    original.length !== 1 ||
    original[0]?.status !== response.status ||
    Object.keys(original[0].headers).length
  )
    return;
  if (
    endpoint.responseKind === "empty" &&
    method === "POST" &&
    response.status === "204"
  ) {
    if (
      admission.mandatoryChecks !== "input" ||
      response.media.length ||
      original[0].media.length
    )
      return;
    return { method, path, query, success: { kind: "empty", status: 204 } };
  }
  if (
    endpoint.responseKind !== "data" ||
    admission.mandatoryChecks !== "input-and-json-data"
  )
    return;
  const status =
    response.status === "200"
      ? 200
      : response.status === "201"
        ? 201
        : undefined;
  const data = jsonSchema(response.media);
  if (
    status === undefined ||
    data === undefined ||
    jsonSchema(original[0].media) !== data ||
    !Object.hasOwn(ir.schemas, data)
  )
    return;
  return { method, path, query, success: { kind: "json", status } };
}
