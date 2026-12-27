import process from "node:process";
import { describe, test, expect } from "vitest";
import { select } from "../src/select/index.ts";
import { selectDocument, selectText } from "./oas30-controls/catalog.mjs";
const op = {
  responses: {
    200: {
      description: "ok",
      content: { "application/json": { schema: { type: "string" } } },
    },
  },
};
const original = {
  openapi: "3.0.4",
  info: { title: "Synthetic", version: "1" },
  paths: { "/items": { get: op }, "/copy": { $ref: "#/paths/~1items" } },
};
const item = {
  id: "items.list",
  name: "listItems",
  source: { method: "GET", path: "/items" },
};
const copy = {
  id: "items.copy",
  name: "copyItems",
  source: { method: "GET", path: "/copy" },
};
const tuple = (path) => JSON.stringify(["items", "GET", path]);
const intent = (endpoint) => ({
  ...endpoint,
  resourceId: "items",
  domain: "items",
  policyRef: endpoint.id,
  execution: { mode: "types-only" },
  query: { kind: "none" },
  response: { kind: "data" },
});
describe.runIf(process.platform === "darwin")(
  "selection evidence boundary",
  () => {
    test.each(
      [
        [],
        [item, { ...item, name: "other" }],
        [{ ...item, resourceId: "other" }],
      ].map((endpoints) => [endpoints]),
    )(
      "reject absent, duplicate or cross-resource configuration %j",
      async (endpoints) => {
        const result = await selectDocument(original, "json", endpoints);
        expect(result).toMatchObject({
          ok: false,
          diagnostics: [{ phase: "load", code: "OAS_RESOURCE_INVALID" }],
        });
        expect(result).not.toHaveProperty("value");
      },
    );
    test("a stale raw pin cannot select; injected evidence cannot replace configured identities", async () => {
      const text = JSON.stringify(original);
      const bad = await selectText(text, "json", [item], {
        expectedRawDigest: "sha256:" + "0".repeat(64),
      });
      expect(bad).toMatchObject({
        ok: false,
        diagnostics: [{ code: "OAS_RAW_PIN_MISMATCH" }],
      });
      expect(bad).not.toHaveProperty("value");
      const result = await selectText(text, "json", [item], {
        endpoints: [copy],
        catalog: {},
        operationFindings: [{}],
        selectedIR: {},
      });
      const { selectedIR, catalog, resolved } = result.value;
      expect(Object.keys(selectedIR.endpoints)).toEqual([item.id]);
      expect(selectedIR.endpoints[item.id].policyRef).toBe(item.id);
      expect(selectedIR.sources.items.documentDigest).toBe(
        resolved.documents.root.rawDigest,
      );
      expect(catalog.sources.items.documentDigest).toBe(
        resolved.documents.root.rawDigest,
      );
    });
    test("a tuple-local finding does not transfer to an alias at the same declaration", async () => {
      const result = await selectDocument(original, "yaml", [item, copy]);
      const { catalog, selectedIR, operationFindings } = result.value;
      expect(operationFindings).toEqual([]);
      const operations = selectedIR.sources.items.operations;
      const origin = operations[tuple("/items")].origin;
      expect(operations[tuple("/copy")].origin).toEqual(origin);
      // A real Path Item ref shares all fields. Isolate sidecar dispatch with a
      // single synthetic finding on this actual admitted, normalized catalog.
      const findings = [
        {
          operationId: tuple("/copy"),
          diagnostic: {
            origin,
            phase: "normalize",
            severity: "warning",
            code: "IR_UNSUPPORTED_OPERATION",
            message: "Deferred",
          },
        },
      ];
      const ok = select(catalog, [intent(item)], findings);
      expect(Object.keys(ok.value.endpoints)).toEqual([item.id]);
      const bad = select(catalog, [intent(item), intent(copy)], findings);
      expect(bad).toEqual({
        ok: false,
        diagnostics: [
          expect.objectContaining({
            endpointId: copy.id,
            code: "IR_UNSUPPORTED_OPERATION",
          }),
        ],
      });
      expect(select(catalog, [intent(item)], undefined)).toMatchObject({
        ok: false,
        diagnostics: [{ code: "IR_CATALOG_INVALID" }],
      });
    });
    test("a negative-composition parent alone blocks the entire selection", async () => {
      const negated = globalThis.structuredClone(original);
      negated.paths["/items"].get.responses[200].content[
        "application/json"
      ].schema.not = { type: "integer" };
      const result = await selectDocument(negated, "json", [item, copy]);
      expect(result).toEqual({
        ok: false,
        diagnostics: [
          expect.objectContaining({
            code: "IR_UNSUPPORTED_KEYWORD",
            origin: expect.objectContaining({
              pointer:
                "/paths/~1items/get/responses/200/content/application~1json/schema/not",
            }),
          }),
        ],
      });
    });
    test("unmatched endpoints cannot overflow the diagnostic ceiling", async () => {
      const absent = Array.from({ length: 257 }, (_, i) => ({
        id: "items.e" + i,
        name: "missing" + i,
        source: { method: "GET", path: "/missing" + i },
      }));
      const at = await selectDocument(original, "json", absent.slice(1));
      expect(at.ok).toBe(false);
      expect(at.diagnostics).toHaveLength(256);
      expect(
        at.diagnostics.every((d) => d.code === "IR_OPERATION_NOT_FOUND"),
      ).toBe(true);
      const over = await selectDocument(original, "json", absent);
      expect(over).toEqual({
        ok: false,
        diagnostics: [
          expect.objectContaining({ phase: "select", code: "IR_LIMIT" }),
        ],
      });
    }, 30000);
  },
);

test.runIf(process.platform === "darwin")(
  "multiple exposures bound copied transport, not symbolic schema recursion",
  async () => {
    const doc = globalThis.structuredClone(original);
    doc.paths["/items"].get.parameters = Array.from(
      { length: 200 },
      (_, i) => ({ name: "q" + i, in: "query", schema: { type: "string" } }),
    );
    const endpoints = Array.from({ length: 50 }, (_, i) => ({
      ...item,
      id: "items.list" + i,
      name: "listItems" + i,
    }));
    const small = await selectDocument(doc, "json", endpoints.slice(0, 2));
    expect(small.ok).toBe(true);
    expect(
      small.value.selectedIR.endpoints["items.list1"].parameters,
    ).toHaveLength(200);
    const large = await selectDocument(doc, "json", endpoints);
    expect(large).toEqual({
      ok: false,
      diagnostics: [
        expect.objectContaining({ phase: "select", code: "IR_LIMIT" }),
      ],
    });
  },
  30000,
);
