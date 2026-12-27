import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";
import { describe, expect, test } from "vitest";
import { generateDocument, generateText } from "./oas30-fixture.mjs";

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
const stream = {
  id: "catalog.stream",
  name: "stream",
  source: { method: "GET", path: "/stream" },
};
const digest = (bytes) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const schemaId = (pointer) => JSON.stringify(["items", "root", pointer]);
const modelId = (name) => schemaId("/components/schemas/" + name);
const root = "src/generated/";
const shared = ["CatalogItem", "Category", "Problem"];
const catalog = { endpoint: detail, base: "GetItem", models: [] };
const orders = {
  endpoint: create,
  base: "CreateOrder",
  models: ["Order", "OrderRequest"],
};
const single = { catalog: { ...catalog, models: shared } };
const both = { catalog, orders, shared: { models: shared } };

function fixture(format, version) {
  const url = new URL(
    "../../../../fixtures/contracts/catalog-order/openapi-3.0." + format,
    import.meta.url,
  );
  return readFileSync(url, "utf8").replace('"3.0.3"', JSON.stringify(version));
}

function reverseMaps(value) {
  if (Array.isArray(value)) return value.map(reverseMaps);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, child]) => [key, reverseMaps(child)]),
  );
}

function checkSelection(ir, version, withOrders) {
  const endpoints = withOrders ? [detail, create] : [detail];
  const operations = endpoints.map(({ source }) =>
    JSON.stringify(["items", source.method, source.path]),
  );
  expect(Object.keys(ir.endpoints)).toEqual(endpoints.map(({ id }) => id));
  expect(Object.keys(ir.sources.items.operations)).toEqual(operations);
  for (const [i, { id, name }] of endpoints.entries()) {
    expect(ir.endpoints[id]).toMatchObject({
      id,
      name,
      domain: id.split(".")[0],
      source: { resourceId: "items", operationId: operations[i] },
    });
  }
  const get = "/paths/~1catalog~1items~1{itemId}";
  const post = "/paths/~1orders/post";
  const media = "/content/application~1json/schema";
  const pointers = [
    get + "/parameters/0/schema",
    get + "/get/responses/200/headers/X-Trace/schema",
    get + "/get/responses/200" + media,
    get + "/get/responses/404" + media,
  ];
  if (withOrders)
    pointers.push(
      post + "/requestBody" + media,
      post + "/responses/201" + media,
      post + "/responses/400" + media,
    );
  const properties = {
    CatalogItem: ["category", "id", "name"],
    Category: ["children", "children/items", "featured", "id"],
    Problem: ["message"],
    ...(withOrders && {
      Order: ["id", "item"],
      OrderRequest: ["item", "quantity"],
    }),
  };
  for (const [model, keys] of Object.entries(properties)) {
    const at = "/components/schemas/" + model;
    pointers.push(at, ...keys.map((key) => at + "/properties/" + key));
  }
  expect(Object.keys(ir.schemas)).toEqual(pointers.map(schemaId).sort());
  for (const pointer of pointers) {
    const id = schemaId(pointer);
    expect(ir.schemas[id]).toMatchObject({
      id,
      origin: {
        resourceId: "items",
        documentId: "root",
        pointer,
        sourceVersion: version,
      },
    });
  }
}

function checkOutput({ plan, artifacts }, layout) {
  const domains = Object.keys(layout);
  const index = root + "index.ts";
  const expected = [
    {
      path: index,
      kind: "barrel",
      owners: domains.map((d) => ["domain", d]),
      dependencies: domains.map((d) => root + d + "/index.ts"),
    },
  ];
  const symbols = [];
  const content = new Map(artifacts.map((file) => [file.path, file.content]));
  expect(content.get(index).match(/^export .*$/gm)).toEqual(
    domains.map((d) => "export * as " + d + ' from "./' + d + '/index.js";'),
  );
  for (const [domain, { endpoint, base, models }] of Object.entries(layout)) {
    const path = root + domain + "/types.ts";
    const barrel = root + domain + "/index.ts";
    const owner = ["domain", domain];
    symbols.push({ path: index, owner, role: "namespace", exportName: domain });
    expected.push({
      path: barrel,
      kind: "barrel",
      owners: [owner],
      dependencies: [path],
    });
    const owners = [];
    if (endpoint) {
      const binding = ["endpoint", endpoint.id];
      owners.push(binding);
      symbols.push(
        { path, owner: binding, role: "data", exportName: base + "Data" },
        { path, owner: binding, role: "input", exportName: base + "Input" },
      );
    }
    for (const model of models) {
      const binding = ["schema", modelId(model)];
      owners.push(binding);
      symbols.push({ path, owner: binding, role: "model", exportName: model });
    }
    const importsShared = layout.shared && endpoint;
    expected.push({
      path,
      kind: "types",
      owners,
      dependencies: importsShared ? [root + "shared/types.ts"] : [],
    });
    const names = symbols
      .filter((symbol) => symbol.path === path)
      .map(({ exportName }) => exportName)
      .sort();
    const types = content.get(path);
    expect(
      [...types.matchAll(/^export type (\w+) =/gm)].map((match) => match[1]),
    ).toEqual(names);
    // Problem is owned through error responses, not referenced by success Data.
    expect(types.match(/^import .*$/gm) ?? []).toEqual(
      importsShared
        ? ['import type { CatalogItem } from "../shared/types.js";']
        : [],
    );
    expect(
      content
        .get(barrel)
        .slice(content.get(barrel).indexOf("export"))
        .trim()
        .replace(/\s+/gu, " ")
        .replace(", }", " }"),
    ).toBe("export type { " + names.join(", ") + ' } from "./types.js";');
  }
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  expected.sort((a, b) => compare(a.path, b.path));
  symbols.sort(
    (a, b) => compare(a.path, b.path) || compare(a.exportName, b.exportName),
  );
  expect(plan.artifacts).toStrictEqual(expected);
  expect(plan.symbols).toStrictEqual(symbols);
  expect(plan.inputDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(artifacts).toHaveLength(expected.length);
  for (const [i, file] of artifacts.entries()) {
    const bytes = Buffer.from(file.content, "utf8");
    expect(bytes.toString("utf8")).toBe(file.content);
    expect(file.content).not.toMatch(/^\uFEFF|\r|AuditRecord/u);
    expect(file.content.endsWith("\n")).toBe(true);
    expect(file).toStrictEqual({
      ...expected[i],
      content: file.content,
      digest: digest(bytes),
    });
  }
}

function generated(result, version) {
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const { resolved, selectedIR, plan, artifacts } = result.value;
  const raw = resolved.documents.root.rawDigest;
  expect(selectedIR.sources.items).toMatchObject({
    version,
    documentDigest: raw,
  });
  const semantic = globalThis.structuredClone(selectedIR);
  delete semantic.sources.items.documentDigest;
  return { raw, output: { semantic, plan, artifacts } };
}

describe.runIf(process.platform === "darwin")(
  "configured OAS 3.0 types and barrels",
  () => {
    test.each(["3.0.0", "3.0.1", "3.0.2", "3.0.3", "3.0.4"])(
      "%s: A catalog, B shared orders, C unused versus selected stream",
      async (version) => {
        const original = JSON.parse(fixture("json", version));
        const reordered = reverseMaps(original);
        const extended = globalThis.structuredClone(original);
        extended.paths[stream.source.path] = {
          get: {
            responses: {
              200: {
                description: "Synthetic stream",
                content: {
                  "text/event-stream": { schema: { type: "string" } },
                },
              },
            },
          },
        };
        const baselines = new Map();
        let refusal;
        for (const format of ["json", "yaml"]) {
          const text = fixture(format, version);
          for (const layout of [single, both]) {
            const endpoints = layout === single ? [detail] : [detail, create];
            const run = async (selection) =>
              generated(await generateText(text, format, selection), version);
            const actual = await run(endpoints);
            expect(actual.raw).toBe(digest(text));
            checkSelection(actual.output.semantic, version, layout === both);
            checkOutput(actual.output, layout);
            expect(await run(endpoints)).toStrictEqual(actual);
            if (format === "json") baselines.set(layout, actual);
            else {
              expect(actual.raw).not.toBe(baselines.get(layout).raw);
              expect(actual.output).toStrictEqual(baselines.get(layout).output);
            }
            const shuffled = generated(
              await generateDocument(reordered, format, endpoints),
              version,
            );
            expect(shuffled.raw).not.toBe(actual.raw);
            expect(shuffled.output).toStrictEqual(actual.output);
            if (layout === single) continue;
            expect(await run([create, detail])).toStrictEqual(actual);
            const unused = generated(
              await generateDocument(extended, format, endpoints),
              version,
            );
            expect(unused.raw).not.toBe(actual.raw);
            expect(unused.output).toStrictEqual(actual.output);
            const result = await generateDocument(extended, format, [
              ...endpoints,
              stream,
            ]);
            expect(result).toStrictEqual({
              ok: false,
              diagnostics: expect.any(Array),
            });
            expect(
              result.diagnostics.filter((d) => d.severity === "error"),
            ).toMatchObject([
              {
                phase: "select",
                code: "IR_UNSUPPORTED_OPERATION",
                endpointId: stream.id,
                origin: {
                  resourceId: "items",
                  documentId: "root",
                  sourceVersion: version,
                  pointer: "/paths/~1stream/get",
                },
              },
            ]);
            if (format === "json") refusal = result.diagnostics;
            else expect(result.diagnostics).toStrictEqual(refusal);
          }
        }
      },
      120000,
    );
  },
);
