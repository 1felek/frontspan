import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { describe, expect, test } from "vitest";
import { selectDocument } from "./oas30-controls/catalog.mjs";

const detail = {
  id: "catalog.detail",
  name: "getItem",
  source: { method: "GET", path: "/catalog/items/{itemId}" },
};
const inspect = {
  id: "orders.inspect",
  name: "inspectOrder",
  source: { method: "POST", path: "/inspect" },
};
const streams = ["stream", "mirror"].map((name) => ({
  id: "catalog." + name,
  name,
  source: { method: "GET", path: "/" + name },
}));
const operationId = ({ source }) =>
  JSON.stringify(["items", source.method, source.path]);
const pointer = (name) => "/components/schemas/" + name;
const model = (name) => JSON.stringify(["items", "root", pointer(name)]);
const origin = (pointer) => ({
  resourceId: "items",
  documentId: "root",
  sourceVersion: "3.0.3",
  pointer,
});
const streamOrigin = origin("/paths/~1stream/get");
const ref = (name) => ({ $ref: "#" + pointer(name) });
const content = (name) => ({ "application/json": { schema: ref(name) } });
const marker = "synthetic-private-marker";

function fixture() {
  const url = new URL(
    "../../../fixtures/contracts/catalog-order/openapi-3.0.json",
    import.meta.url,
  );
  const doc = JSON.parse(readFileSync(url, "utf8"));
  doc.paths["/stream"] = {
    get: {
      responses: {
        200: {
          description: marker,
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
      },
    },
  };
  doc.paths["/mirror"] = { $ref: "#/paths/~1stream" };
  doc.paths["/inspect"] = {
    post: {
      parameters: [{ $ref: "#/components/parameters/Filter" }],
      requestBody: { $ref: "#/components/requestBodies/Input" },
      responses: {
        200: { description: marker, content: content("Result") },
        422: { $ref: "#/components/responses/Rejected" },
      },
    },
  };
  doc.components.parameters = {
    Filter: { name: "filter", in: "query", schema: ref("Filter") },
  };
  doc.components.requestBodies = { Input: { content: content("Input") } };
  doc.components.responses = {
    Rejected: {
      description: marker,
      content: content("Failure"),
      headers: { "X-Reason": { $ref: "#/components/headers/Reason" } },
    },
  };
  doc.components.headers = { Reason: { schema: ref("Reason") } };
  // Each edge has a distinct finding beyond it, even when its parent already blocks selection.
  const deferred = { type: "string", default: marker };
  Object.assign(doc.components.schemas, {
    Filter: deferred,
    Reason: deferred,
    Failure: { type: "string", not: ref("Problem") },
    Input: {
      type: "object",
      properties: {
        rows: { type: "array", items: ref("Extras") },
        choice: ref("Choice"),
      },
    },
    Extras: { type: "object", additionalProperties: ref("ExtraValue") },
    ExtraValue: deferred,
    Choice: {
      type: "object",
      properties: { kind: { type: "string" } },
      discriminator: { propertyName: "kind", mapping: { variant: "Variant" } },
    },
    Variant: { type: "object", readOnly: true },
    Result: {
      type: "string",
      allOf: [ref("All")],
      anyOf: [ref("Any")],
      oneOf: [ref("One")],
    },
    All: deferred,
    Any: deferred,
    One: deferred,
  });
  return doc;
}

const keywordErrors = [
  ["All", "default"],
  ["Any", "default"],
  ["Choice", "discriminator"],
  ["ExtraValue", "default"],
  ["Extras", "additionalProperties"],
  ["Failure", "not"],
  ["Filter", "default"],
  ["One", "default"],
  ["Reason", "default"],
  ["Result", "allOf"],
  ["Result", "anyOf"],
  ["Result", "oneOf"],
  ["Variant", "readOnly"],
].map(([name, keyword]) => ({
  code: "IR_UNSUPPORTED_KEYWORD",
  schemaId: model(name),
  origin: origin(pointer(name) + "/" + keyword),
}));

function refused(result, expected) {
  expect(result).toEqual({ ok: false, diagnostics: expect.any(Array) });
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
    expected.map((finding) =>
      expect.objectContaining({ phase: "select", ...finding }),
    ),
  );
  const serialized = JSON.stringify(result.diagnostics);
  expect(serialized).not.toContain(marker);
  expect(serialized).not.toMatch(
    /oas30-catalog-|\/Users\/|\/private\/|node_modules|stderr|stack/,
  );
}

describe.runIf(process.platform === "darwin")(
  "configured OAS 3.0 selection: unused findings",
  () => {
    test.each(["json", "yaml"])(
      "%s: preserve private evidence outside the selected closure",
      async (format) => {
        const result = await selectDocument(fixture(), format, [detail]);
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
        const { catalog, operationFindings, notEdges, selectedIR } =
          result.value;
        expect(Object.keys(selectedIR.endpoints)).toEqual([detail.id]);
        expect(Object.keys(selectedIR.sources.items.operations)).toEqual([
          operationId(detail),
        ]);
        expect(
          Object.keys(selectedIR.schemas).filter((id) =>
            /^\/components\/schemas\/[^/]+$/u.test(
              selectedIR.schemas[id].origin.pointer,
            ),
          ),
        ).toEqual(["CatalogItem", "Category", "Problem"].map(model));
        expect(selectedIR).not.toHaveProperty("notEdges");
        expect(notEdges).toEqual([
          { from: model("Failure"), to: model("Failure/not") },
        ]);
        expect(catalog.schemas[model("Failure/not")].ref).toBe(
          model("Problem"),
        );
        expect(
          catalog.schemas[model("Choice")].discriminator.mapping.variant,
        ).toBe(model("Variant"));
        expect(catalog.schemas[model("Extras")].additionalProperties).toBe(
          model("Extras/additionalProperties"),
        );
        expect(
          operationFindings
            .map(({ operationId, diagnostic }) => [
              operationId,
              diagnostic.message,
            ])
            .sort(),
        ).toEqual(
          streams
            .flatMap((endpoint) =>
              [
                "Event stream response semantics are deferred.",
                "A response requires one application/json schema without encoding.",
              ].map((message) => [operationId(endpoint), message]),
            )
            .sort(),
        );
        for (const { operationId: id, diagnostic } of operationFindings) {
          expect(catalog.sources.items.operations[id].origin).toEqual(
            streamOrigin,
          );
          expect(diagnostic).toMatchObject({
            phase: "normalize",
            severity: "warning",
            code: "IR_UNSUPPORTED_OPERATION",
            origin: streamOrigin,
          });
        }
      },
    );

    test.each([...streams, inspect])(
      "$id: adding one endpoint refuses the whole selection in both encodings",
      async (endpoint) => {
        const expected =
          endpoint.id === inspect.id
            ? keywordErrors
            : [
                {
                  code: "IR_UNSUPPORTED_OPERATION",
                  endpointId: endpoint.id,
                  origin: streamOrigin,
                },
              ];
        const json = await selectDocument(fixture(), "json", [
          detail,
          endpoint,
        ]);
        const yaml = await selectDocument(fixture(), "yaml", [
          detail,
          endpoint,
        ]);
        refused(json, expected);
        refused(yaml, expected);
        expect(yaml.diagnostics).toEqual(json.diagnostics);
      },
      30000,
    );
  },
);
