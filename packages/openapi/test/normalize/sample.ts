import type {
  Dialect,
  Pointer,
  ResolvedInput,
} from "../../src/internal/contracts.js";
import type { JsonObject } from "../../src/normalize/model.js";

export const digest: `sha256:${string}` = `sha256:${"1".repeat(64)}`;
export type Edges = ResolvedInput["refs"];

export function resolved(
  value: JsonObject,
  refs: Edges = [],
  dialect: Dialect = "3.1.0",
): ResolvedInput {
  return {
    resourceId: "catalog-order",
    rootDocumentId: "root",
    dialect,
    documents: { root: { json: value, rawDigest: digest } },
    refs,
  };
}

export function localEdge(
  fromPointer: Pointer,
  toPointer: Pointer,
): Edges[number] {
  return {
    fromDocumentId: "root",
    fromPointer,
    toDocumentId: "root",
    toPointer,
  };
}

export const samplePath = "/catalog/items/{itemId}";
export const sampleOperation = "/paths/~1catalog~1items~1{itemId}/get";
const itemSchema = "/components/schemas/Item";
export const sample = resolved(
  {
    openapi: "3.1.0",
    paths: {
      [samplePath]: {
        get: {
          parameters: [
            {
              in: "path",
              name: "itemId",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Item found",
              content: {
                "application/json": { schema: { $ref: `#${itemSchema}` } },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Item: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", readOnly: true },
            sibling: { $ref: `#${itemSchema}` },
          },
        },
      },
    },
  },
  [
    localEdge(
      `${sampleOperation}/responses/200/content/application~1json/schema/$ref`,
      itemSchema,
    ),
    localEdge(`${itemSchema}/properties/sibling/$ref`, itemSchema),
  ],
);
