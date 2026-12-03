import type {
  ContractIR,
  Diagnostic,
  ExposedContract,
  Origin,
} from "@frontspan/core";
import { operationIdentity, type Select } from "../internal/contracts.js";

type SourceCatalog = Parameters<Select>[0];
type ExplicitSelection = Parameters<Select>[1][number];
type OperationFinding = Parameters<Select>[2][number];
type CatalogSource = SourceCatalog["sources"][string];
type SourceOperation = CatalogSource["operations"][string];
type SchemaNode = SourceCatalog["schemas"][string];

type Match = {
  readonly source: CatalogSource;
  readonly operation: SourceOperation;
  readonly keysMatch: boolean;
};
type Edge = { readonly id: string; readonly origin: Origin };

type Report = (
  diagnostic: Omit<Diagnostic, "phase" | "severity">,
  resourceId?: string,
) => void;

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const orderedSet = (values: readonly string[]) =>
  [...new Set(values)].sort(compare);

type ReadonlyData<T> = { readonly [K in keyof T]: ReadonlyData<T[K]> };

type IRView = SourceCatalog & {
  readonly irVersion: ContractIR["irVersion"];
  readonly endpoints: Readonly<Record<string, ReadonlyData<ExposedContract>>>;
};

// Canonicalize value data, not the graph: edges remain ID strings. Own property
// creation preserves data keys such as "__proto__" without changing prototypes.
function canonicalData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalData);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compare(left, right))
        .map(([key, child]) => [key, canonicalData(child)]),
    );
  }
  return value;
}

function canonicalIR(value: IRView): ContractIR {
  // The inputs have the core IR shape, and canonicalData constructs mutable copies.
  return canonicalData(value) as ContractIR;
}

function operationEdges(operation: SourceOperation): Edge[] {
  const edges = operation.parameters.map(({ schema, origin }) => ({
    id: schema,
    origin,
  }));
  const append = (id: string | undefined) => {
    if (id !== undefined) edges.push({ id, origin: operation.origin });
  };
  for (const media of operation.request?.media ?? []) append(media.schema);
  for (const response of operation.responses) {
    for (const media of response.media) append(media.schema);
    for (const header of Object.values(response.headers)) append(header);
  }
  return edges;
}

function schemaEdges(node: SchemaNode): string[] {
  const edges = [
    ...Object.values(node.properties ?? {}),
    ...Object.values(node.discriminator?.mapping ?? {}),
    ...(node.prefixItems ?? []),
    ...(node.allOf ?? []),
    ...(node.anyOf ?? []),
    ...(node.oneOf ?? []),
  ];
  if (node.ref !== undefined) edges.push(node.ref);
  if (node.items !== undefined) edges.push(node.items);
  if (typeof node.additionalProperties === "string")
    edges.push(node.additionalProperties);
  return edges;
}

function canonicalRequired<T extends { readonly required?: readonly string[] }>(
  node: T,
): T {
  return node.required
    ? { ...node, required: orderedSet(node.required) }
    : node;
}

function schemasFor(
  roots: Edge[],
  schemas: SourceCatalog["schemas"],
  report: Report,
) {
  const visited = new Map<string, SchemaNode>();
  for (let edge = roots.pop(); edge !== undefined; edge = roots.pop()) {
    if (visited.has(edge.id)) continue;
    if (!Object.hasOwn(schemas, edge.id)) {
      report({
        code: "REF_UNRESOLVED",
        message:
          "A selected schema reference does not resolve in the source catalog.",
        origin: edge.origin,
        schemaId: edge.id,
      });
      continue;
    }
    const node = schemas[edge.id]!;
    if (node.id !== edge.id) {
      report({
        code: "IR_CATALOG_ID_INVALID",
        message: "A selected schema ID disagrees with its catalog key.",
        origin: node.origin,
        schemaId: edge.id,
      });
    }
    visited.set(edge.id, canonicalRequired(node));

    const unsupported = new Set(node.unsupported);
    if (node.prefixItems !== undefined)
      unsupported.add(`${node.origin.pointer}/prefixItems`);
    for (const pointer of unsupported) {
      report({
        code: "IR_UNSUPPORTED_KEYWORD",
        message: "A selected schema uses an unsupported keyword.",
        origin: { ...node.origin, pointer },
        schemaId: edge.id,
      });
    }
    for (const id of schemaEdges(node)) roots.push({ id, origin: node.origin });
  }
  return Object.fromEntries(visited);
}

function materializeEndpoint(
  selection: ExplicitSelection,
  operation: SourceOperation,
) {
  const {
    id,
    domain,
    name,
    resourceId,
    execution,
    response,
    query,
    policyRef,
  } = selection;
  const responseMapping = "mapping" in response ? response.mapping : undefined;
  const success: SourceOperation["responses"][number][] = [];
  const errors: SourceOperation["responses"][number][] = [];
  for (const declaration of operation.responses) {
    // This partitions declarations; runtime status matching (including default) is separate.
    (/^2(?:[0-9]{2}|XX)$/.test(declaration.status) ? success : errors).push(
      declaration,
    );
  }
  return {
    id,
    domain,
    name,
    source: { resourceId, operationId: operation.id },
    execution,
    parameters: operation.parameters,
    ...(operation.request !== undefined && { request: operation.request }),
    success,
    errors,
    responseKind: response.kind,
    ...(responseMapping !== undefined && { responseMapping }),
    query,
    policyRef,
  };
}

export const select: Select = (
  catalog,
  explicitSelections,
  operationFindings,
) => {
  const evidence = new Map<
    string,
    { diagnostic: Diagnostic; order: readonly string[] }
  >();
  const report: Report = (
    details,
    resourceId = details.origin?.resourceId ?? "",
  ) => {
    const diagnostic: Diagnostic = {
      phase: "select",
      severity: "error",
      ...details,
    };
    const { origin, code, endpointId, schemaId } = diagnostic;
    const order = [
      resourceId,
      origin?.pointer ?? "",
      code,
      origin?.documentId ?? "",
      origin?.sourceVersion ?? "",
      endpointId ?? "",
      schemaId ?? "",
    ];
    evidence.set(JSON.stringify(order), { diagnostic, order });
  };

  const matches = new Map<string, Match | null>();
  for (const [sourceKey, source] of Object.entries(catalog.sources)) {
    for (const [operationRecordKey, operation] of Object.entries(
      source.operations,
    )) {
      const key = operationIdentity(
        source.resourceId,
        operation.method,
        operation.path,
      );
      matches.set(
        key,
        matches.has(key)
          ? null
          : {
              source,
              operation,
              keysMatch:
                sourceKey === source.resourceId &&
                operationRecordKey === key &&
                operation.id === key,
            },
      );
    }
  }

  const blockedOperations = new Map<string, Diagnostic[]>();
  if (!Array.isArray(operationFindings)) {
    report({
      code: "IR_CATALOG_INVALID",
      message: "The source catalog is missing its operation findings.",
    });
  } else {
    const findings: readonly OperationFinding[] = operationFindings;
    for (const finding of findings) {
      const { operationId, diagnostic } = finding ?? {};
      const match =
        typeof operationId === "string" ? matches.get(operationId) : undefined;
      if (
        !match?.keysMatch ||
        diagnostic?.phase !== "normalize" ||
        (diagnostic.severity !== "warning" && diagnostic.severity !== "info") ||
        typeof diagnostic.code !== "string" ||
        diagnostic.code.length === 0 ||
        typeof diagnostic.message !== "string"
      ) {
        report({
          code: "IR_CATALOG_INVALID",
          message:
            "An operation finding must identify a unique source operation and a nonterminal normalization diagnostic.",
        });
        continue;
      }
      const blockers = blockedOperations.get(match.operation.id) ?? [];
      blockers.push(diagnostic);
      blockedOperations.set(match.operation.id, blockers);
    }
  }

  const counts = new Map<string, number>();
  for (const { id } of explicitSelections)
    counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, count] of counts) {
    if (count > 1)
      report({
        code: "IR_ENDPOINT_ID_DUPLICATE",
        message: "An authored endpoint ID is selected more than once.",
        endpointId: id,
      });
  }

  const roots: Edge[] = [];
  const selectedSources = new Map<
    string,
    { source: CatalogSource; operations: Map<string, SourceOperation> }
  >();
  const endpoints = new Map<string, ReturnType<typeof materializeEndpoint>>();
  for (const intent of explicitSelections) {
    if (counts.get(intent.id)! > 1) continue;
    const match = matches.get(
      operationIdentity(
        intent.resourceId,
        intent.source.method,
        intent.source.path,
      ),
    );
    if (!match) {
      report(
        {
          code:
            match === null
              ? "IR_OPERATION_AMBIGUOUS"
              : "IR_OPERATION_NOT_FOUND",
          message:
            match === null
              ? "More than one source operation matches the explicit selection."
              : "No source operation matches the explicit selection.",
          endpointId: intent.id,
        },
        intent.resourceId,
      );
      continue;
    }
    const { source, operation, keysMatch } = match;
    if (!keysMatch) {
      report({
        code: "IR_CATALOG_ID_INVALID",
        message:
          "A selected operation or source key disagrees with its catalog identity.",
        origin: operation.origin,
        endpointId: intent.id,
      });
      continue;
    }
    // Different operation identities can share a referenced Path Item origin.
    for (const finding of blockedOperations.get(operation.id) ?? []) {
      report({
        code: finding.code,
        message: "A selected operation uses unsupported semantics.",
        origin: finding.origin ?? operation.origin,
        endpointId: intent.id,
      });
    }
    // Sprint 2 selects identity contracts. Do not claim unprojected schemas satisfy a
    // non-identity mapping or pagination contract; those need the reviewed projector.
    const mapping = Object.entries(
      ("mapping" in intent.response ? intent.response.mapping : undefined) ??
        {},
    );
    if (
      intent.response.kind === "paginated" ||
      mapping.some(
        ([field, pointer]) =>
          field !== "data" || pointer !== "" || intent.response.kind !== "data",
      )
    ) {
      report({
        code: "IR_PROJECTION_UNSUPPORTED",
        message: "Selection does not implement this response projection.",
        origin: operation.origin,
        endpointId: intent.id,
      });
    }
    const endpoint = materializeEndpoint(intent, operation);
    if (
      endpoint.responseKind === "empty" &&
      endpoint.success.some(({ media }) => media.length > 0)
    ) {
      report({
        code: "IR_RESPONSE_KIND_MISMATCH",
        message: "An empty endpoint cannot declare success response media.",
        origin: operation.origin,
        endpointId: intent.id,
      });
    }
    const selected = selectedSources.get(source.resourceId) ?? {
      source,
      operations: new Map(),
    };
    if (!selected.operations.has(operation.id)) {
      selected.operations.set(operation.id, {
        ...operation,
        tags: orderedSet(operation.tags),
      });
      for (const edge of operationEdges(operation)) roots.push(edge);
    }
    selectedSources.set(source.resourceId, selected);
    endpoints.set(intent.id, endpoint);
  }

  const schemas = schemasFor(roots, catalog.schemas, report);
  if (evidence.size > 0) {
    const diagnostics = [...evidence.values()]
      .sort((a, b) => {
        for (let i = 0; i < a.order.length; i++) {
          const delta = compare(a.order[i]!, b.order[i]!);
          if (delta !== 0) return delta;
        }
        return 0;
      })
      .map(({ diagnostic }) => canonicalData(diagnostic) as Diagnostic);
    return { ok: false, diagnostics };
  }

  const sources = Object.fromEntries(
    [...selectedSources].map(([id, { source, operations }]) => [
      id,
      { ...source, operations: Object.fromEntries(operations) },
    ]),
  );
  return {
    ok: true,
    value: canonicalIR({
      irVersion: 1,
      sources,
      schemas,
      endpoints: Object.fromEntries(endpoints),
    }),
    diagnostics: [],
  };
};
