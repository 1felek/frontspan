import type {
  ExplicitSelection,
  ResolvedInput,
} from "../../src/internal/contracts.js";

// Handwritten resolver output, not evidence of parsing or filesystem confinement.
export const resolvedExample = {
  resourceId: "catalog",
  rootDocumentId: "catalog.json",
  dialect: "3.1.2",
  documents: {
    "catalog.json": {
      json: {
        openapi: "3.1.2",
        info: { title: "Synthetic catalog", version: "1.0.0" },
        paths: {
          "/products/{id}": {
            get: {
              operationId: "getProduct",
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
              ],
              responses: {
                "200": {
                  description: "Product",
                  content: {
                    "application/json": {
                      schema: { $ref: "models.json#/$defs/Product~1Record" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      rawDigest:
        "sha256:8cf2773faca68f4f79b711395d5562a12c0b5f3cf94f106ef7a261c70b37cc1d",
    },
    "models.json": {
      json: {
        $defs: {
          "Product/Record": {
            type: "object",
            properties: {
              id: { type: "string" },
              related: { $ref: "#/$defs/Product~1Record" },
            },
            required: ["id"],
          },
        },
      },
      rawDigest:
        "sha256:31d999ff8d67edeaf9a8973cde14f76376236e3052b8c2626b745264439327ca",
    },
  },
  refs: [
    {
      fromDocumentId: "catalog.json",
      fromPointer:
        "/paths/~1products~1{id}/get/responses/200/content/application~1json/schema/$ref",
      toDocumentId: "models.json",
      toPointer: "/$defs/Product~1Record",
    },
    {
      fromDocumentId: "models.json",
      fromPointer: "/$defs/Product~1Record/properties/related/$ref",
      toDocumentId: "models.json",
      toPointer: "/$defs/Product~1Record",
    },
  ],
} as const satisfies ResolvedInput;

const authoredIntent = {
  id: "catalog.detail",
  resourceId: "catalog",
  source: { method: "GET", path: "/products/{id}" },
  domain: "catalog",
  name: "getProduct",
  execution: { mode: "direct" },
  response: { kind: "data" },
  query: { kind: "query" },
} as const;

export const selectionExample = [
  { ...authoredIntent, policyRef: "fixture-policy" },
] as const satisfies readonly ExplicitSelection[];
