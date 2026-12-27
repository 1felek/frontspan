import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { describe, expect, test } from "vitest";
import { selectText } from "./oas30-controls/catalog.mjs";

const detail = {
  id: "catalog.detail",
  name: "getItem",
  source: { method: "GET", path: "/catalog/items/{itemId}" },
};
const create = {
  id: "orders.create",
  name: "createOrder",
  source: { method: "POST", path: "/orders" },
};
const get = "/paths/~1catalog~1items~1{itemId}/get";
const parameter = "/paths/~1catalog~1items~1{itemId}/parameters/0";
const post = "/paths/~1orders/post";
const trace = get + "/responses/200/headers/X-Trace/schema";
const body = (at) => at + "/content/application~1json/schema";
const response = (at, status) => body(at + "/responses/" + status);
const model = (name) => "/components/schemas/" + name;
const schema = (pointer) => JSON.stringify(["items", "root", pointer]);
const operation = ({ method, path }) => JSON.stringify(["items", method, path]);
const origin = (pointer, sourceVersion) => ({
  resourceId: "items",
  documentId: "root",
  pointer,
  sourceVersion,
});
const media = (pointer) => [
  { contentType: "application/json", schema: schema(pointer) },
];
const ref = (name) => ({ ref: schema(model(name)) });
function properties(name, ...keys) {
  return {
    properties: Object.fromEntries(
      keys.map((key) => [key, schema(model(name + "/properties/" + key))]),
    ),
  };
}

// Each entry is a retained schema pointer and its complete outgoing dependency fields.
const catalogEdges = {
  [parameter + "/schema"]: {},
  [trace]: {},
  [response(get, 200)]: ref("CatalogItem"),
  [response(get, 404)]: ref("Problem"),
  [model("CatalogItem")]: properties("CatalogItem", "category", "id", "name"),
  [model("CatalogItem/properties/category")]: ref("Category"),
  [model("CatalogItem/properties/id")]: {},
  [model("CatalogItem/properties/name")]: {},
  [model("Category")]: properties("Category", "children", "featured", "id"),
  [model("Category/properties/children")]: {
    items: schema(model("Category/properties/children/items")),
  },
  [model("Category/properties/children/items")]: ref("Category"),
  [model("Category/properties/featured")]: ref("CatalogItem"),
  [model("Category/properties/id")]: {},
  [model("Problem")]: properties("Problem", "message"),
  [model("Problem/properties/message")]: {},
};
const orderEdges = {
  [body(post + "/requestBody")]: ref("OrderRequest"),
  [response(post, 201)]: ref("Order"),
  [response(post, 400)]: ref("Problem"),
  [model("Order")]: properties("Order", "id", "item"),
  [model("Order/properties/id")]: {},
  [model("Order/properties/item")]: ref("CatalogItem"),
  [model("OrderRequest")]: properties("OrderRequest", "item", "quantity"),
  [model("OrderRequest/properties/item")]: ref("CatalogItem"),
  [model("OrderRequest/properties/quantity")]: {},
};

function checkSchemas(schemas, withOrder, version) {
  const expected = withOrder
    ? { ...catalogEdges, ...orderEdges }
    : catalogEdges;
  expect(Object.keys(schemas)).toEqual(
    Object.keys(expected).map(schema).sort(),
  );
  for (const [pointer, edges] of Object.entries(expected)) {
    const id = schema(pointer);
    const node = schemas[id];
    expect(node.id).toBe(id);
    expect(node.origin).toEqual(origin(pointer, version));
    const actual = {};
    for (const key of [
      "properties",
      "ref",
      "items",
      "prefixItems",
      "allOf",
      "anyOf",
      "oneOf",
      "discriminator",
    ]) {
      if (node[key] !== undefined) actual[key] = node[key];
    }
    if (typeof node.additionalProperties === "string")
      actual.additionalProperties = node.additionalProperties;
    expect(actual, pointer).toEqual(edges);
  }
}

function checkBinding(ir, intent, version) {
  const { id, name, source } = intent;
  const operationId = operation(source);
  const op = ir.sources.items.operations[operationId];
  const isGet = source.method === "GET";
  const at = isGet ? get : post;
  const success = isGet ? "200" : "201";
  const error = isGet ? "404" : "400";
  expect(op).toMatchObject({
    id: operationId,
    ...source,
    operationId: isGet ? "lookupItem" : "submitOrder",
    origin: origin(at, version),
    security: isGet ? [] : [{ CatalogKey: [] }],
  });
  expect(op.parameters).toMatchObject(
    isGet
      ? [
          {
            name: "itemId",
            in: "path",
            required: true,
            schema: schema(parameter + "/schema"),
            origin: origin(parameter, version),
          },
        ]
      : [],
  );
  const request = isGet
    ? undefined
    : { required: true, media: media(body(post + "/requestBody")) };
  expect(op.request).toEqual(request);
  const responses = [
    {
      status: success,
      media: media(response(at, success)),
      headers: isGet ? { "X-Trace": schema(trace) } : {},
    },
    { status: error, media: media(response(at, error)), headers: {} },
  ];
  expect(op.responses).toEqual(responses);
  const endpoint = ir.endpoints[id];
  expect(endpoint).toMatchObject({
    id,
    name,
    domain: id.split(".")[0],
    source: { resourceId: "items", operationId },
  });
  expect(endpoint.parameters).toEqual(op.parameters);
  expect(endpoint.request).toEqual(request);
  expect(endpoint.success).toEqual([responses[0]]);
  expect(endpoint.errors).toEqual([responses[1]]);
}

function fixture(format, version) {
  const url = new URL(
    "../../../fixtures/contracts/catalog-order/openapi-3.0." + format,
    import.meta.url,
  );
  return readFileSync(url, "utf8").replace('"3.0.3"', JSON.stringify(version));
}

function frozen(value) {
  return (
    value === null ||
    typeof value !== "object" ||
    (Object.isFrozen(value) && Object.values(value).every(frozen))
  );
}

async function selected(format, version, endpoints) {
  const text = fixture(format, version);
  const rawDigest = "sha256:" + createHash("sha256").update(text).digest("hex");
  const result = await selectText(text, format, endpoints);
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  expect(result.diagnostics).toEqual([]);
  expect(frozen(result.value)).toBe(true);
  const {
    selectedIR: ir,
    catalog,
    resolved,
    operationFindings,
    notEdges,
  } = result.value;
  expect(operationFindings).toEqual([]);
  expect(notEdges).toEqual([]);
  expect(resolved.documents.root.rawDigest).toBe(rawDigest);
  expect(catalog.sources.items.documentDigest).toBe(rawDigest);
  expect(ir.irVersion).toBe(1);
  expect(Object.keys(ir.sources)).toEqual(["items"]);
  expect(ir.sources.items).toMatchObject({
    id: "items",
    resourceId: "items",
    kind: "openapi",
    version,
    documentDigest: rawDigest,
  });
  const withOrder = endpoints.includes(create);
  const operations = withOrder
    ? [operation(detail.source), operation(create.source)]
    : [operation(detail.source)];
  expect(Object.keys(ir.sources.items.operations)).toEqual(operations);
  expect(Object.keys(ir.endpoints)).toEqual(
    endpoints.map(({ id }) => id).sort(),
  );
  for (const endpoint of endpoints) checkBinding(ir, endpoint, version);
  checkSchemas(ir.schemas, withOrder, version);
  return ir;
}

describe.runIf(process.platform === "darwin")(
  "configured OAS 3.0 selection",
  () => {
    test.each(["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4"])(
      "%s: exact catalog-only and cross-domain closures in both original encodings",
      async (version) => {
        for (const endpoints of [[detail], [detail, create]]) {
          const json = await selected("json", version, endpoints);
          const yaml = await selected("yaml", version, endpoints);
          const expected = globalThis.structuredClone(json);
          expect(yaml.sources.items.documentDigest).not.toBe(
            json.sources.items.documentDigest,
          );
          expected.sources.items.documentDigest =
            yaml.sources.items.documentDigest;
          expect(yaml).toStrictEqual(expected);
        }
      },
      60000,
    );

    test("endpoint order does not affect serialized IR; distinct exposures share one operation and closure", async () => {
      const alternate = { ...detail, id: "store.detail", name: "showItem" };
      const forward = await selected("json", "3.0.3", [
        detail,
        create,
        alternate,
      ]);
      const reverse = await selected("json", "3.0.3", [
        alternate,
        create,
        detail,
      ]);
      expect(JSON.stringify(reverse)).toBe(JSON.stringify(forward));
    }, 30000);

    test.each([
      { method: "POST", path: detail.source.path },
      { method: "GET", path: "/Catalog/items/{itemId}" },
      { method: "GET", path: "/catalog/items/{id}" },
    ])(
      "requires the exact method and path: $method $path",
      async (source) => {
        const result = await selectText(fixture("yaml", "3.0.3"), "yaml", [
          create,
          { ...detail, name: "lookupItem", source },
        ]);
        expect(result.ok).toBe(false);
        expect(result).not.toHaveProperty("value");
        expect(result.diagnostics).toMatchObject([
          {
            phase: "select",
            severity: "error",
            code: "IR_OPERATION_NOT_FOUND",
            endpointId: detail.id,
          },
        ]);
      },
      20000,
    );
  },
);
