import { expect, it } from "vitest";
import { normalize } from "../../src/normalize/index.js";
import { resolved } from "./sample.js";

const id = (pointer: string) =>
  JSON.stringify(["catalog-order", "root", pointer]);

it("keeps Swagger body/response media, collection serialization, headers and binary schema provenance", () => {
  const result = normalize(
    resolved(
      {
        swagger: "2.0",
        consumes: ["application/xml", "application/json"],
        produces: ["application/json"],
        securityDefinitions: {
          basic: { type: "basic" },
          oauth: {
            type: "oauth2",
            flow: "application",
            tokenUrl: "https://fixture.invalid/token",
            scopes: { view: "View synthetic data" },
          },
        },
        security: [{ basic: [] }, { oauth: ["view"] }],
        paths: {
          "/orders": {
            post: {
              parameters: [
                {
                  name: "ids",
                  in: "query",
                  type: "array",
                  collectionFormat: "multi",
                  items: { type: "integer" },
                },
                {
                  name: "body",
                  in: "body",
                  required: true,
                  schema: { type: "string", "x-nullable": true, minLength: 1 },
                },
              ],
              produces: ["application/octet-stream"],
              responses: {
                "204": { description: "Empty" },
                "200": {
                  description: "Binary",
                  schema: { type: "file" },
                  headers: { "X-Count": { type: "integer", minimum: 0 } },
                },
              },
            },
          },
        },
      },
      [],
      "2.0",
    ),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.diagnostics).toEqual([]);
  const { schemas, sources } = result.value.catalog;
  const source = sources["catalog-order"];
  expect(source.version).toBe("2.0");
  expect(source.securitySchemes).toEqual({
    basic: { kind: "http", scheme: "basic" },
    oauth: {
      kind: "oauth2",
      metadata: {
        flows: {
          clientCredentials: {
            scopes: { view: "View synthetic data" },
            tokenUrl: "https://fixture.invalid/token",
          },
        },
      },
    },
  });
  const [operation] = Object.values(source.operations);
  const pointer = "/paths/~1orders/post";
  expect(operation.security).toEqual([{ basic: [] }, { oauth: ["view"] }]);
  expect(operation.parameters[0]).toMatchObject({
    name: "ids",
    in: "query",
    style: "form",
    explode: true,
    schema: id(`${pointer}/parameters/0`),
  });
  expect(schemas[operation.parameters[0].schema].items).toBe(
    id(`${pointer}/parameters/0/items`),
  );
  const body = id(`${pointer}/parameters/1/schema`);
  expect(operation.request).toEqual({
    required: true,
    media: [
      { contentType: "application/xml", schema: body },
      { contentType: "application/json", schema: body },
    ],
  });
  expect(schemas[body]).toMatchObject({
    types: ["null", "string"],
    constraints: { minLength: 1 },
  });
  const binary = id(`${pointer}/responses/200/schema`);
  const header = id(`${pointer}/responses/200/headers/X-Count`);
  expect(operation.responses).toEqual([
    {
      status: "200",
      media: [{ contentType: "application/octet-stream", schema: binary }],
      headers: { "X-Count": header },
    },
    { status: "204", media: [], headers: {} },
  ]);
  expect(schemas[binary]).toMatchObject({
    types: ["string"],
    format: "binary",
  });
  expect(schemas[header].constraints).toEqual({ minimum: 0 });
});

it("preserves Swagger response arrays with no items constraint", () => {
  const result = normalize(
    resolved(
      {
        swagger: "2.0",
        produces: ["application/json"],
        paths: {
          "/orders": {
            get: {
              responses: {
                "200": { description: "OK", schema: { type: "array" } },
              },
            },
          },
        },
      },
      [],
      "2.0",
    ),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const schema =
    result.value.catalog.schemas[
      id("/paths/~1orders/get/responses/200/schema")
    ];
  expect(schema.types).toEqual(["array"]);
  expect(schema).not.toHaveProperty("items");
  expect(result.diagnostics).toEqual([]);
});

it("diagnoses Swagger formData and unrepresentable collection encodings without substituting a schema", () => {
  const result = normalize(
    resolved(
      {
        swagger: "2.0",
        consumes: ["multipart/form-data"],
        paths: {
          "/upload": {
            post: {
              parameters: [
                { name: "file", in: "formData", required: true, type: "file" },
                {
                  name: "labels",
                  in: "formData",
                  type: "array",
                  collectionFormat: "multi",
                  items: { type: "string" },
                },
                {
                  name: "ids",
                  in: "query",
                  type: "array",
                  collectionFormat: "tsv",
                  items: { type: "integer" },
                },
              ],
              responses: {
                "200": { description: "OK", schema: { type: "string" } },
              },
            },
          },
        },
      },
      [],
      "2.0",
    ),
  );
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const op = Object.values(
    result.value.catalog.sources["catalog-order"].operations,
  )[0];
  expect(op.request).toEqual({
    required: true,
    media: [{ contentType: "multipart/form-data" }],
  });
  expect(
    result.value.catalog.schemas[id("/paths/~1upload/post/parameters/0")]
      .format,
  ).toBe("binary");
  expect(op.responses[0].media).toEqual([]);
  expect(result.diagnostics).toHaveLength(3);
  for (const diagnostic of result.diagnostics) {
    expect(diagnostic).toMatchObject({
      code: "IR_UNSUPPORTED_OPERATION",
      severity: "warning",
      origin: op.origin,
    });
  }
});
