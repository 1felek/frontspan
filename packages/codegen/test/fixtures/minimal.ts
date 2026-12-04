import type { ContractIR } from "@frontspan/core";

const resourceId = "synthetic-widgets";
const documentId = "widgets.json";
const origin = (pointer: string) => ({
  resourceId,
  documentId,
  pointer,
  sourceVersion: "2.0",
});
const path = "/widgets/{id}";
const operationId = JSON.stringify([resourceId, "GET", path]);
const endpointId = "widgets.read";
const pointer = "/paths/~1widgets~1{id}/get";
const idOrigin = origin(`${pointer}/parameters/0`);
const dataOrigin = origin(`${pointer}/responses/200/schema`);
const idSchema = JSON.stringify([resourceId, documentId, idOrigin.pointer]);
const dataSchema = JSON.stringify([resourceId, documentId, dataOrigin.pointer]);

const ir: ContractIR = {
  irVersion: 1,
  sources: {
    [resourceId]: {
      id: resourceId,
      resourceId,
      kind: "openapi",
      version: "2.0",
      documentDigest: `sha256:${"0".repeat(64)}`,
      securitySchemes: {},
      operations: {
        [operationId]: {
          id: operationId,
          operationId: "upstreamWidgetLookup",
          method: "GET",
          path,
          tags: ["widgets"],
          origin: origin(pointer),
          parameters: [
            {
              in: "path",
              name: "id",
              required: true,
              schema: idSchema,
              style: "simple",
              explode: false,
              allowReserved: false,
              origin: idOrigin,
            },
          ],
          responses: [
            {
              status: "200",
              media: [{ contentType: "application/json", schema: dataSchema }],
              headers: {},
            },
          ],
          security: [],
        },
      },
    },
  },
  schemas: {
    [idSchema]: { id: idSchema, origin: idOrigin, types: ["string"] },
    [dataSchema]: { id: dataSchema, origin: dataOrigin, types: ["string"] },
  },
  endpoints: {},
};
const operation = ir.sources[resourceId]!.operations[operationId]!;
ir.endpoints[endpointId] = {
  id: endpointId,
  domain: "widgets",
  name: "readWidget",
  source: { resourceId, operationId },
  execution: { mode: "direct" },
  parameters: operation.parameters,
  success: operation.responses,
  errors: [],
  responseKind: "data",
  query: { kind: "query" },
  policyRef: "synthetic-policy",
};

export const minimalInput = { ir, generatedRoot: "src/generated" };
