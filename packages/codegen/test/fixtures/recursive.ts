import type {
  ContractIR,
  ExposedContract,
  Parameter,
  Response,
  SchemaNode,
  SourceOperation,
} from "@frontspan/core";

const resourceId = "synthetic-trees";
const documentId = "trees.json";
const origin = (pointer: string) => ({
  resourceId,
  documentId,
  pointer,
  sourceVersion: "2.0",
});
const schemaId = (pointer: string) =>
  JSON.stringify([resourceId, documentId, pointer]);
const tree = "/definitions/TreeNode";
const branch = "/definitions/Branch";
const auditRecord = "/definitions/AuditRecord";
const rawEnvelope = "/definitions/UpstreamEnvelope";

function buildInput() {
  const schemas: ContractIR["schemas"] = {};
  const operations: Record<string, SourceOperation> = {};
  const endpoints: Record<string, ExposedContract> = {};
  const node = (pointer: string, fields: Omit<SchemaNode, "id" | "origin">) => {
    const id = schemaId(pointer);
    schemas[id] = { id, origin: origin(pointer), ...fields };
    return id;
  };
  const reference = (pointer: string, target: string) =>
    node(pointer, { ref: schemaId(target) });
  const json = (status: string, schema: string): Response => ({
    status,
    media: [{ contentType: "application/json", schema }],
    headers: {},
  });
  const operation = (
    method: SourceOperation["method"],
    path: string,
    fields: Pick<
      SourceOperation,
      "operationId" | "tags" | "responses" | "request"
    >,
    parameters: Parameter[] = [],
  ) => {
    const id = JSON.stringify([resourceId, method, path]);
    operations[id] = {
      id,
      method,
      path,
      origin: origin(
        `/paths/${path.replaceAll("/", "~1")}/${method.toLowerCase()}`,
      ),
      parameters,
      security: [],
      ...fields,
    };
    return id;
  };
  const parameter = (
    pointer: string,
    name: string,
    location: Parameter["in"],
    required: boolean,
  ): Parameter => ({
    name,
    in: location,
    required,
    schema: node(pointer, { types: ["string"] }),
    origin: origin(pointer),
    style: location === "query" ? "form" : "simple",
    explode: location === "query",
    allowReserved: false,
  });

  node(tree, {
    types: ["object"],
    description: "Synthetic tree. Literal delimiters: */ ` ${notAnExpression}",
    additionalProperties: false,
    required: ["id", "label", "state"],
    properties: {
      id: node(`${tree}/properties/id`, { types: ["string"] }),
      label: node(`${tree}/properties/label`, { types: ["string", "null"] }),
      state: node(`${tree}/properties/state`, {
        types: ["string"],
        enum: ["live", "draft"],
      }),
      note: node(`${tree}/properties/note`, { types: ["string"] }),
      'display/name~"': node(`${tree}/properties/display~1name~0"`, {
        types: ["string"],
      }),
      children: node(`${tree}/properties/children`, {
        types: ["array"],
        items: reference(`${tree}/properties/children/items`, tree),
      }),
      branch: reference(`${tree}/properties/branch`, branch),
    },
  });
  node(branch, {
    types: ["object"],
    additionalProperties: false,
    required: ["node"],
    properties: { node: reference(`${branch}/properties/node`, tree) },
  });
  node(rawEnvelope, {
    types: ["object"],
    required: ["payload"],
    properties: {
      payload: reference(`${rawEnvelope}/properties/payload`, tree),
    },
  });
  node(auditRecord, {
    types: ["object"],
    required: ["sequence"],
    properties: {
      sequence: node(`${auditRecord}/properties/sequence`, {
        types: ["integer"],
      }),
    },
  });

  const catalog = "/paths/~1catalog~1trees~1{id}/get";
  const read = operation(
    "GET",
    "/catalog/trees/{id}",
    {
      operationId: "lookupRawTree",
      tags: ["trees", "catalog"],
      responses: [
        json("200", reference(`${catalog}/responses/200/schema`, rawEnvelope)),
      ],
    },
    [
      parameter(`${catalog}/parameters/0`, "id", "path", true),
      parameter(`${catalog}/parameters/1`, "search", "query", false),
      parameter(`${catalog}/parameters/2`, "x-view", "header", true),
    ],
  );
  endpoints["catalog.read"] = {
    id: "catalog.read",
    domain: "catalog",
    name: "readTree",
    source: { resourceId, operationId: read },
    execution: { mode: "direct" },
    parameters: operations[read]!.parameters,
    // Model the already-projected public type without a runtime mapping instruction.
    success: [json("200", schemaId(tree))],
    errors: [],
    responseKind: "data",
    query: { kind: "query" },
    policyRef: "synthetic-policy",
  };

  const library = "/paths/~1library~1trees/post";
  const save = operation("POST", "/library/trees", {
    operationId: "storeRawTree",
    tags: ["library"],
    request: {
      required: true,
      media: [
        {
          contentType: "application/json",
          schema: reference(`${library}/parameters/0/schema`, tree),
        },
      ],
    },
    responses: [
      json("201", reference(`${library}/responses/201/schema`, tree)),
    ],
  });
  endpoints["library.save"] = {
    id: "library.save",
    domain: "library",
    name: "saveTree",
    source: { resourceId, operationId: save },
    execution: { mode: "direct" },
    parameters: [],
    request: operations[save]!.request!,
    success: operations[save]!.responses,
    errors: [],
    responseKind: "data",
    query: { kind: "mutation", invalidates: ["catalog.read"] },
    policyRef: "synthetic-policy",
  };

  operation("GET", "/internal/audit", {
    operationId: "getAudit",
    tags: ["audit"],
    responses: [
      json(
        "200",
        reference(
          "/paths/~1internal~1audit/get/responses/200/schema",
          auditRecord,
        ),
      ),
    ],
  });

  const ir: ContractIR = {
    irVersion: 1,
    sources: {
      [resourceId]: {
        id: resourceId,
        resourceId,
        kind: "openapi",
        version: "2.0",
        documentDigest: `sha256:${"1".repeat(64)}`,
        operations,
        securitySchemes: {},
      },
    },
    schemas,
    endpoints,
  };
  return { ir, generatedRoot: "src/generated" };
}

export const recursiveInput = buildInput();
export const recursiveCases = {
  reordered() {
    const input = buildInput();
    const reversed = <T>(map: Record<string, T>) =>
      Object.fromEntries(Object.entries(map).reverse());
    const source = input.ir.sources[resourceId]!;
    source.operations = reversed(source.operations);
    for (const op of Object.values(source.operations)) op.tags.reverse();
    for (const schema of Object.values(input.ir.schemas)) {
      if (schema.properties) schema.properties = reversed(schema.properties);
      schema.required?.reverse();
    }
    input.ir.schemas = reversed(input.ir.schemas);
    input.ir.endpoints = reversed(input.ir.endpoints);
    return input;
  },
  symbolCollision() {
    const input = buildInput();
    const save = input.ir.endpoints["library.save"]!;
    save.domain = "catalog";
    save.name = "readTree";
    return input;
  },
  invalidName() {
    const input = buildInput();
    input.ir.endpoints["catalog.read"]!.name = "read-tree";
    return input;
  },
  reservedDomain() {
    const input = buildInput();
    input.ir.endpoints["catalog.read"]!.domain = "shared";
    return input;
  },
  unsupportedSelected() {
    const input = buildInput();
    const pointer = `${tree}/properties/children`;
    const children = input.ir.schemas[schemaId(pointer)]!;
    children.unsupported = [`${pointer}/prefixItems`];
    return input;
  },
};
