import type { Origin } from "@frontspan/core";
import type { Select } from "../../src/internal/contracts.js";

type SourceCatalog = Parameters<Select>[0];
type SourceOperation = SourceCatalog["sources"][string]["operations"][string];
type SchemaNode = SourceCatalog["schemas"][string];
type ExplicitSelection = Parameters<Select>[1][number];

const dialect = "3.1.0";
const document = "synthetic.openapi.json";

export function origin(resourceId: string, pointer: string): Origin {
  return { resourceId, documentId: document, pointer, sourceVersion: dialect };
}

export function schemaId(resourceId: string, pointer: string): string {
  return JSON.stringify([resourceId, document, pointer]);
}

export const modelId = (resourceId: string, name: string) =>
  schemaId(resourceId, `/components/schemas/${name}`);

export const operationId = (resourceId: string, method: string, path: string) =>
  JSON.stringify([resourceId, method, path]);

export function operation(
  resourceId: string,
  method: SourceOperation["method"],
  path: string,
  fields: Partial<SourceOperation> = {},
): SourceOperation {
  return {
    id: operationId(resourceId, method, path),
    method,
    path,
    tags: [],
    origin: origin(
      resourceId,
      `/paths/${path.replaceAll("~", "~0").replaceAll("/", "~1")}/${method.toLowerCase()}`,
    ),
    parameters: [],
    responses: [],
    security: [],
    ...fields,
  };
}

export function node(
  resourceId: string,
  pointer: string,
  fields: Omit<SchemaNode, "id" | "origin">,
): SchemaNode {
  return {
    id: schemaId(resourceId, pointer),
    origin: origin(resourceId, pointer),
    ...fields,
  };
}

export function catalog(
  resourceId: string,
  operations: readonly SourceOperation[],
  schemas: readonly SchemaNode[],
): SourceCatalog {
  return {
    sources: {
      [resourceId]: {
        id: resourceId,
        resourceId,
        kind: "openapi",
        version: dialect,
        documentDigest: `sha256:${"0".repeat(64)}`,
        operations: Object.fromEntries(operations.map((op) => [op.id, op])),
        securitySchemes: {
          CatalogKey: { kind: "apiKey", in: "header", name: "X-Catalog-Key" },
        },
      },
    },
    schemas: Object.fromEntries(schemas.map((node) => [node.id, node])),
  };
}

export function intent(
  id: string,
  resourceId: string,
  method: ExplicitSelection["source"]["method"],
  path: string,
): ExplicitSelection {
  return {
    id,
    resourceId,
    source: { method, path },
    domain: id.split(".")[0]!,
    name: id.split(".")[1]!,
    execution: { mode: "direct" },
    response: { kind: "data" },
    query: { kind: method === "GET" ? "query" : "mutation" },
    policyRef: `policy:${id}`,
  };
}

export const media = (schema?: string, contentType = "application/json") => ({
  contentType,
  ...(schema !== undefined && { schema }),
});

export const catalogResource = "catalog-order";
const c = catalogResource;
const itemPath = "/catalog/items/{itemId}";
const catalogModel = (name: string) => modelId(c, name);
const model = (name: string, fields: Omit<SchemaNode, "id" | "origin">) =>
  node(c, `/components/schemas/${name}`, fields);

const getItem = operation(c, "GET", itemPath, {
  operationId: "lookupItem",
  tags: ["catalog"],
  parameters: [
    {
      name: "itemId",
      in: "path",
      required: true,
      style: "simple",
      explode: false,
      allowReserved: false,
      origin: origin(c, "/paths/~1catalog~1items~1{itemId}/parameters/0"),
      schema: catalogModel("ItemId"),
    },
  ],
  responses: [
    {
      status: "200",
      media: [media(catalogModel("CatalogItem"))],
      headers: { "X-Trace": catalogModel("Trace") },
    },
    { status: "404", media: [media(catalogModel("Problem"))], headers: {} },
  ],
});
const createOrder = operation(c, "POST", "/orders", {
  operationId: "submitOrder",
  tags: ["orders"],
  request: { required: true, media: [media(catalogModel("OrderRequest"))] },
  responses: [
    { status: "201", media: [media(catalogModel("Order"))], headers: {} },
    { status: "400", media: [media(catalogModel("Problem"))], headers: {} },
  ],
  security: [{ CatalogKey: [] }],
});
const audit = operation(c, "GET", "/internal/audit", {
  responses: [
    { status: "200", media: [media(catalogModel("AuditRecord"))], headers: {} },
  ],
});

const childArray = schemaId(
  c,
  "/components/schemas/Category/properties/children",
);
export const catalogOrder = catalog(
  c,
  [audit, createOrder, getItem],
  [
    model("Order", {
      types: ["object"],
      properties: { item: catalogModel("CatalogItem") },
    }),
    model("CatalogItem", {
      types: ["object"],
      properties: { category: catalogModel("Category") },
    }),
    model("AuditRecord", { types: ["object"] }),
    model("ItemId", { types: ["string"] }),
    model("Trace", { types: ["string"] }),
    model("Problem", { types: ["object"] }),
    model("Category", {
      types: ["object"],
      properties: {
        featured: catalogModel("CatalogItem"),
        children: childArray,
      },
    }),
    node(c, "/components/schemas/Category/properties/children", {
      types: ["array"],
      items: catalogModel("Category"),
    }),
    model("OrderRequest", {
      types: ["object"],
      properties: { item: catalogModel("CatalogItem") },
    }),
  ],
);

export const catalogIntents = [
  intent("orders.create", c, "POST", "/orders"),
  intent("catalog.getItem", c, "GET", itemPath),
] as const;
