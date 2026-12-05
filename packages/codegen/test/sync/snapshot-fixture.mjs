import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { expect } from "vitest";

export const resource = "catalog";
export const endpoint = "catalog.read";
export const op = JSON.stringify([resource, "GET", "/items"]);
const audit = JSON.stringify([resource, "GET", "/audit"]);
const origin = (pointer) => ({
  resourceId: resource,
  documentId: "root",
  pointer,
  sourceVersion: "2.0",
});
const schemaId = (pointer) => JSON.stringify([resource, "root", pointer]);
export const item = schemaId("/definitions/Item");
const branch = schemaId("/definitions/Branch");
const spare = schemaId("/definitions/Spare");
export const digest = (data) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");
// Independent byte oracle. Fixture keys are not ECMAScript array indices.
export function canonical(data) {
  if (data === null || typeof data !== "object") return JSON.stringify(data);
  if (Array.isArray(data)) return "[" + data.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(data)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(data[key]))
      .join(",") +
    "}"
  );
}
export const bytes = (data) => Buffer.from(canonical(data) + "\n");
export function fixture() {
  const responses = [
    {
      status: "200",
      media: [{ contentType: "application/json", schema: item }],
      headers: {},
    },
  ];
  return {
    snapshotVersion: 1,
    irVersion: 1,
    basePath: "/",
    source: {
      id: resource,
      resourceId: resource,
      kind: "openapi",
      version: "2.0",
      documentDigest: digest("synthetic raw bytes"),
      securitySchemes: {},
      operations: {
        [op]: {
          id: op,
          method: "GET",
          path: "/items",
          tags: [],
          origin: origin("/paths/~1items/get"),
          parameters: [],
          responses,
          security: [],
        },
        [audit]: {
          id: audit,
          method: "GET",
          path: "/audit",
          tags: ["audit"],
          origin: origin("/paths/~1audit/get"),
          parameters: [],
          responses: [{ status: "204", media: [], headers: {} }],
          security: [],
        },
      },
    },
    blockedOperations: [audit],
    schemas: {
      [item]: {
        id: item,
        origin: origin("/definitions/Item"),
        types: ["object"],
        properties: { branch },
      },
      [branch]: {
        id: branch,
        origin: origin("/definitions/Branch"),
        types: ["object"],
        properties: { parent: item },
      },
      [spare]: {
        id: spare,
        origin: origin("/definitions/Spare"),
        unsupported: ["/definitions/Spare/not"],
      },
    },
    endpoints: {
      [endpoint]: {
        id: endpoint,
        domain: "catalog",
        name: "readItems",
        source: { resourceId: resource, operationId: op },
        execution: { mode: "direct" },
        parameters: [],
        success: JSON.parse(JSON.stringify(responses)),
        errors: [],
        responseKind: "data",
        query: { kind: "query" },
        policyRef: endpoint,
      },
    },
  };
}

export function pass(result) {
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  return result.value;
}
