import type {
  ContractIR,
  ExposedContract,
  SchemaNode,
  SourceOperation,
} from "@frontspan/core";
import { parseStrictJson } from "@frontspan/core/strict-json";
import type { Outcome } from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import { Problems } from "../internal/validation.js";
import { canonicalJson } from "../plan/canonical.js";
import { endpointEdges, schemaEdges } from "../plan/graph.js";
import { snapshotPath, type BaselineLock } from "./baseline-lock.js";
import { byteDigest, snapshotUtf8 } from "./snapshot-bytes.mjs";
import {
  mediaIdentity,
  schemaIdentity,
  snapshotShape,
  type ResourceSnapshot,
} from "./snapshot-shape.js";

export type { ResourceSnapshot } from "./snapshot-shape.js";

type SnapshotPin = BaselineLock["resources"][string];
type EndpointPin = BaselineLock["endpoints"][string];
// Match the existing Core revision reader's per-file ceiling.
export const maxSnapshotBytes = 256 * 1024;
const own = <T>(values: Record<string, T>, id: string): T | undefined =>
  Object.hasOwn(values, id) ? values[id] : undefined;
const same = (a: unknown, b: unknown) =>
  canonicalJson(a ?? null) === canonicalJson(b ?? null);
const successStatus = (status: string) => /^2[0-9]{2}$/u.test(status);
const unique = <T>(values: readonly T[]) =>
  new Set(values).size === values.length;

function closure(nodes: Record<string, SchemaNode>, roots: string[]) {
  const result = new Map<string, SchemaNode>();
  for (let id = roots.pop(); id !== undefined; id = roots.pop()) {
    if (result.has(id)) continue;
    const node = own(nodes, id);
    if (
      node === undefined ||
      node.unsupported?.length ||
      node.prefixItems !== undefined
    )
      return;
    result.set(id, node);
    for (const child of schemaEdges(node)) roots.push(child);
  }
  return Object.fromEntries(result);
}

function transport(
  op: SourceOperation,
  schemas: ResourceSnapshot["schemas"],
  resource: string,
) {
  const template = new Set(
    [...op.path.matchAll(/\{([^/{}]+)\}/gu)].map((match) => match[1]),
  );
  if (
    !op.parameters.every(
      (p) =>
        p.origin.resourceId === resource &&
        own(schemas, p.schema) !== undefined &&
        (p.in !== "path" || (p.required && template.delete(p.name))),
    ) ||
    template.size ||
    !unique(
      op.parameters.map((p) =>
        JSON.stringify([
          p.in,
          p.in === "header" ? p.name.toLowerCase() : p.name,
        ]),
      ),
    )
  )
    return false;
  const validMedia = (media: SourceOperation["responses"][number]["media"]) => {
    const seen = new Set<string>();
    return media.every((entry) => {
      const identity = mediaIdentity(entry.contentType);
      if (!identity || seen.has(identity.key)) return false;
      seen.add(identity.key);
      return (
        entry.schema === undefined || own(schemas, entry.schema) !== undefined
      );
    });
  };
  return (
    (op.request === undefined || validMedia(op.request.media)) &&
    op.responses.length > 0 &&
    unique(op.responses.map((r) => r.status)) &&
    op.responses.every(
      (r) =>
        validMedia(r.media) &&
        unique(Object.keys(r.headers).map((h) => h.toLowerCase())) &&
        Object.values(r.headers).every((id) => own(schemas, id) !== undefined),
    )
  );
}

// Swagger non-body parameters use the normalizer's legacy schema projection:
// explicit scalar or array type, with items and literal constraints; no compositions.
function wireShape(
  node: SchemaNode | undefined,
  allowArray: boolean,
  schemas: ResourceSnapshot["schemas"],
): boolean {
  if (
    !node?.types?.length ||
    node.ref ||
    node.allOf ||
    node.anyOf ||
    node.oneOf ||
    node.booleanSchema !== undefined
  )
    return false;
  const types = node.types.filter((type) => type !== "null");
  if (
    node.types.includes("null") &&
    (node.enum === undefined || node.enum.includes(null))
  )
    return false;
  const type = types[0];
  if (type === "array") {
    return (
      allowArray &&
      ((node.enum !== undefined &&
        node.enum.every(
          (value) =>
            Array.isArray(value) &&
            value.every((item) => item !== null && typeof item !== "object"),
        )) ||
        (node.items !== undefined &&
          wireShape(own(schemas, node.items), false, schemas)))
    );
  }
  return (
    type === "string" ||
    type === "number" ||
    type === "integer" ||
    type === "boolean"
  );
}

function selectable(
  operation: SourceOperation,
  schemas: ResourceSnapshot["schemas"],
) {
  const media = [
    ...(operation.request?.media ?? []),
    ...operation.responses.flatMap((r) => r.media),
  ];
  return (
    (operation.request === undefined || operation.request.media.length > 0) &&
    media.every(
      (entry) =>
        entry.schema !== undefined &&
        mediaIdentity(entry.contentType)?.base !== "text/event-stream",
    ) &&
    operation.parameters.every(
      (p) =>
        (p.in === "query"
          ? p.style === "form"
          : p.style === "simple" && !p.explode) &&
        wireShape(own(schemas, p.schema), p.in === "query", schemas),
    )
  );
}

function freezeGraph<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeGraph(child);
  }
  return value;
}

function operationMatches(
  endpoint: ExposedContract,
  operation: SourceOperation,
) {
  return (
    same(endpoint.parameters, operation.parameters) &&
    same(endpoint.request, operation.request) &&
    same(
      endpoint.success,
      operation.responses.filter((r) => successStatus(r.status)),
    ) &&
    same(
      endpoint.errors,
      operation.responses.filter((r) => !successStatus(r.status)),
    ) &&
    (endpoint.responseKind !== "empty" ||
      endpoint.success.every((r) => r.media.length === 0)) &&
    (endpoint.responseKind === "data" ||
      Object.keys(endpoint.responseMapping ?? {}).length === 0) &&
    (endpoint.query.invalidates === undefined ||
      (endpoint.query.kind === "mutation" &&
        unique(endpoint.query.invalidates)))
  );
}

function graph(snapshot: ResourceSnapshot) {
  const { source, schemas, endpoints, blockedOperations } = snapshot;
  const resource = source.resourceId;
  if (
    source.id !== resource ||
    blockedOperations.some((id) => !own(source.operations, id))
  )
    return;
  for (const [id, node] of Object.entries(schemas)) {
    if (
      node.id !== id ||
      node.origin.resourceId !== resource ||
      schemaIdentity(node.origin) !== id ||
      schemaEdges(node).some((child) => !own(schemas, child)) ||
      (node.enum !== undefined &&
        (!node.enum.length ||
          !unique(node.enum.map((item) => canonicalJson(item)))))
    )
      return;
  }
  const routeShapes = new Map<string, string>();
  for (const [id, op] of Object.entries(source.operations)) {
    const routeShape = op.path.replaceAll(/\{[^/{}]+\}/gu, "{}");
    const prior = routeShapes.get(routeShape);
    if (
      op.origin.resourceId !== resource ||
      op.id !== id ||
      id !== JSON.stringify([resource, op.method, op.path]) ||
      (prior !== undefined && prior !== op.path) ||
      !transport(op, schemas, resource)
    )
      return;
    routeShapes.set(routeShape, op.path);
    for (const alternative of op.security) {
      for (const [key, scopes] of Object.entries(alternative)) {
        const scheme = own(source.securitySchemes, key);
        if (!scheme || (scheme.kind !== "oauth2" && scopes.length)) return;
        if (scheme.kind === "oauth2") {
          const { scopes: declared } = scheme.metadata as { scopes: string[] };
          if (scopes.some((scope) => !declared.includes(scope))) return;
        }
      }
    }
  }
  const selectedOperations = new Map<string, SourceOperation>();
  const selectedSchemas = new Map<string, SchemaNode>();
  const pins = new Map<string, EndpointPin>();
  const blocked = new Set(blockedOperations);
  // Deduplicate closure work when multiple exposed endpoints share one source operation.
  const closures = new Map<string, Record<string, SchemaNode>>();
  for (const [id, endpoint] of Object.entries(endpoints)) {
    const operation = own(source.operations, endpoint.source.operationId);
    if (
      !operation ||
      blocked.has(operation.id) ||
      id !== endpoint.id ||
      endpoint.source.resourceId !== resource ||
      !selectable(operation, schemas) ||
      !operationMatches(endpoint, operation)
    )
      return;
    let reachable = closures.get(operation.id);
    if (reachable === undefined) {
      reachable = closure(schemas, endpointEdges(endpoint));
      if (!reachable) return;
      closures.set(operation.id, reachable);
      selectedOperations.set(operation.id, operation);
      for (const [key, node] of Object.entries(reachable))
        selectedSchemas.set(key, node);
    }
    pins.set(id, {
      sourceOperationId: operation.id,
      exposedDigest: sha256(
        canonicalJson({ irVersion: 1, endpoint, schemas: reachable }),
      ),
    });
  }
  const selectedIR: ContractIR = {
    irVersion: 1,
    sources: selectedOperations.size
      ? {
          [resource]: {
            ...source,
            operations: Object.fromEntries(selectedOperations),
          },
        }
      : {},
    endpoints,
    schemas: Object.fromEntries(selectedSchemas),
  };
  return { selectedIR, endpointPins: Object.fromEntries(pins) };
}

export type VerifiedSnapshot = Readonly<{
  snapshot: ResourceSnapshot;
  selectedIR: ContractIR;
  resourcePin: SnapshotPin;
  endpointPins: Readonly<Record<string, EndpointPin>>;
}>;

type SnapshotError =
  | "SNAPSHOT_MISSING"
  | "SNAPSHOT_INVALID"
  | "SNAPSHOT_VERSION"
  | "SNAPSHOT_BYTES_MISMATCH"
  | "SNAPSHOT_SOURCE_MISMATCH";

function invalid(code: SnapshotError): Outcome<never> {
  const problems = new Problems();
  problems.report(
    code,
    {
      SNAPSHOT_MISSING: "An approved pinned snapshot is missing.",
      SNAPSHOT_INVALID:
        "Expected a canonical v1 Swagger snapshot with a valid source and exposed graph.",
      SNAPSHOT_VERSION: "Unsupported snapshot or IR version.",
      SNAPSHOT_BYTES_MISMATCH:
        "The exact snapshot bytes do not match the baseline.",
      SNAPSHOT_SOURCE_MISMATCH:
        "The snapshot resource or source evidence does not match the baseline.",
    }[code],
  );
  return problems.failure();
}

/** Private codec for already-authorized snapshot bytes. No network, reads, or diagnostic payloads. */
export function verifySnapshot(
  resource: string,
  bytes: Uint8Array | undefined,
  expected?: SnapshotPin,
): Outcome<VerifiedSnapshot> {
  if (bytes === undefined) return invalid("SNAPSHOT_MISSING");
  if (bytes.byteLength === 0 || bytes.byteLength > maxSnapshotBytes)
    return invalid("SNAPSHOT_INVALID");
  try {
    const captured = new Uint8Array(bytes);
    const snapshotDigest = byteDigest(captured);
    if (expected && expected.snapshotDigest !== snapshotDigest)
      return invalid("SNAPSHOT_BYTES_MISMATCH");
    const text = snapshotUtf8(captured);
    const value = parseStrictJson(text);
    if (
      value !== null &&
      typeof value === "object" &&
      ["snapshotVersion", "irVersion"].some((key) => {
        const version: unknown = Object.getOwnPropertyDescriptor(
          value,
          key,
        )?.value;
        return Number.isSafeInteger(version) && version !== 1;
      })
    )
      return invalid("SNAPSHOT_VERSION");
    if (!snapshotShape(value) || canonicalJson(value) + "\n" !== text)
      return invalid("SNAPSHOT_INVALID");
    const result = graph(value);
    if (!result) return invalid("SNAPSHOT_INVALID");
    const { documentDigest: rawDigest, ...semanticSource } = value.source;
    const resourcePin: SnapshotPin = {
      sourceVersion: "2.0",
      rawDigest,
      snapshotDigest,
      sourceDigest: sha256(
        canonicalJson({
          irVersion: 1,
          source: semanticSource,
          basePath: value.basePath,
          schemas: value.schemas,
          blockedOperations: value.blockedOperations,
        }),
      ),
    };
    if (
      value.source.resourceId !== resource ||
      !snapshotPath(resource, snapshotDigest) ||
      (expected && !same(resourcePin, expected))
    )
      return invalid("SNAPSHOT_SOURCE_MISMATCH");
    return {
      ok: true,
      value: freezeGraph({ snapshot: value, ...result, resourcePin }),
      diagnostics: [],
    };
  } catch {
    return invalid("SNAPSHOT_INVALID");
  }
}
