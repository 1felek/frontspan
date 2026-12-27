import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, test } from "vitest";
import { renderTypes, renderBarrels } from "../../src/types/index.js";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { checkRenderWork } from "../../../../scripts/oas30-work.mjs";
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
const fixture = (format) =>
  readFileSync(
    new URL(
      "../../../../fixtures/contracts/catalog-order/openapi-3.0." + format,
      import.meta.url,
    ),
    "utf8",
  );
const data = () => JSON.parse(fixture("json"));
function refused(result, code) {
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty("value");
  expect(result.diagnostics.map((d) => d.code)).toContain(code);
  expect(JSON.stringify(result.diagnostics)).not.toMatch(
    /\/Users\/|oas30-catalog-|node_modules|Synthetic-private-marker/,
  );
}
function response(doc, schema) {
  doc.paths[detail.source.path].get.responses[200].content[
    "application/json"
  ].schema = schema;
  return doc;
}
function extra(name) {
  const doc = data();
  doc.components.schemas[name] = { type: "string" };
  doc.components.schemas.CatalogItem.properties.other = {
    $ref: "#/components/schemas/" + name,
  };
  return doc;
}
// Inline references can expand well beyond the bounded original's JSON depth.
function expanding(length, binary = false) {
  const doc = data();
  const properties = {};
  const edge = (i) => ({ $ref: "#/components/schemas/Pool/properties/n" + i });
  for (let i = 0; i < length; i++)
    properties["n" + i] = binary
      ? { type: "object", properties: { a: edge(i + 1), b: edge(i + 1) } }
      : edge(i + 1);
  properties["n" + length] = { type: "string" };
  doc.components.schemas.Pool = { type: "object", properties };
  return response(doc, edge(0));
}
const fingerprint = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function evidence() {
  const result = await generateText(fixture("json"), "json", [detail, create]);
  expect(result.ok).toBe(true);
  const { artifacts, plan, selectedIR, generatedRoot } = result.value;
  const input = { ir: selectedIR, generatedRoot };
  const types = renderTypes(input, plan);
  const barrels = renderBarrels(input, plan);
  expect(types.ok && barrels.ok).toBe(true);
  expect(
    finalizeArtifacts(plan, [...types.value, ...barrels.value]).value,
  ).toStrictEqual(artifacts);
  refused(finalizeArtifacts(plan, types.value), "GEN_DRAFT_MISSING");
  const duplicate = { ...plan.artifacts[0] };
  for (const [path, code] of [
    [duplicate.path, "GEN_DUPLICATE_PRODUCER"],
    [duplicate.path.toUpperCase(), "GEN_PATH_COLLISION"],
  ]) {
    refused(
      finalizeArtifacts(
        { ...plan, artifacts: [...plan.artifacts, { ...duplicate, path }] },
        artifacts,
      ),
      code,
    );
  }
  if (child)
    process.stdout.write(
      "OAS30_INVENTORY " +
        JSON.stringify({
          plan: plan.inputDigest,
          files: artifacts.map(({ path, content, digest }) => ({
            path,
            digest,
            content,
          })),
        }) +
        "\n",
    );
  return fingerprint({ plan, artifacts, selectedIR });
}
const child = process.env.FRONTSPAN_OAS30_CHILD === "1";
describe.runIf(process.platform === "darwin")(
  "configured generation boundaries",
  () => {
    test("fresh process byte identity", async () => {
      const digest = await evidence();
      if (child) {
        process.stdout.write("OAS30_IDENTITY " + digest + "\n");
        return;
      }
      const require = createRequire(import.meta.url);
      const bin = join(
        dirname(require.resolve("vitest/package.json")),
        "vitest.mjs",
      );
      for (let i = 0; i < 2; i++) {
        const run = spawnSync(
          process.execPath,
          [
            bin,
            "run",
            "--no-cache",
            "test/integration/oas30-controls.test.mjs",
            "-t",
            "fresh process byte identity",
          ],
          {
            cwd: fileURLToPath(new URL("../../", import.meta.url)),
            env: {
              CI: "true",
              NODE_DISABLE_COMPILE_CACHE: "1",
              NO_COLOR: "1",
              FRONTSPAN_OAS30_CHILD: "1",
            },
            timeout: 30000,
            encoding: "utf8",
          },
        );
        expect(run.status, run.stdout + run.stderr).toBe(0);
        expect(run.stdout).toContain("OAS30_IDENTITY " + digest);
      }
    }, 70000);
    test("only verified configured selection and root can determine output", async () => {
      const forged = {
        plan: {},
        ir: {},
        generatedRoot: "unexpected",
        selectedIR: {},
        operationFindings: [],
        artifacts: [],
      };
      const doc = data();
      const field = doc.components.schemas.CatalogItem.properties.name;
      Object.assign(field, {
        minLength: 1,
        maxLength: 20,
        pattern: "^[a-z]+$",
      });
      const result = await generateDocument(doc, "json", [detail], forged, {
        generated: "types/custom",
      });
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      const { selectedIR, artifacts } = result.value;
      expect(artifacts.map((a) => a.path)).toEqual([
        "types/custom/catalog/index.ts",
        "types/custom/catalog/types.ts",
        "types/custom/index.ts",
      ]);
      expect(
        selectedIR.schemas[
          JSON.stringify([
            "items",
            "root",
            "/components/schemas/CatalogItem/properties/name",
          ])
        ].constraints,
      ).toEqual({ minLength: 1, maxLength: 20, pattern: "^[a-z]+$" });
      refused(
        await generateDocument(data(), "json", [detail], {
          ...forged,
          expectedRawDigest: "sha256:" + "0".repeat(64),
        }),
        "OAS_RAW_PIN_MISMATCH",
      );
      refused(
        await generateDocument(data(), "json", [], forged),
        "OAS_RESOURCE_INVALID",
      );
      refused(
        await generateDocument(
          response(data(), { type: "string", not: { type: "string" } }),
          "yaml",
          [detail, create],
          forged,
        ),
        "IR_UNSUPPORTED_KEYWORD",
      );
    });
    test.each([
      [
        "reserved endpoint",
        data(),
        { ...detail, name: "class" },
        "OAS_RESOURCE_INVALID",
      ],
      [
        "reserved shared directory",
        data(),
        { ...detail, id: "shared.detail" },
        "GEN_DOMAIN_NAME",
      ],
      ["unsafe model", extra("123"), "", "GEN_SCHEMA_NAME"],
      [
        "endpoint/model collision",
        extra("GetItemInput"),
        "",
        "GEN_SYMBOL_COLLISION",
      ],
      [
        "case-folded symbol collision",
        extra("catalogitem"),
        "",
        "GEN_SYMBOL_COLLISION",
      ],
      ["inline depth", expanding(65), "", "GEN_OUTPUT_LIMIT"],
      ["expanded node count", expanding(16, true), "", "GEN_OUTPUT_LIMIT"],
    ])(
      "%s refuses without drafts",
      async (_, doc, endpoint, code) => {
        refused(
          await generateDocument(doc, "json", [endpoint || detail]),
          code,
        );
      },
      30000,
    );
    test("aggregate work includes repeated property text before rendering", () => {
      // A small DAG with 4096 leaf uses. Each internal node costs 16
      // plus two single-character keys at 22 each. Each leaf costs 16,
      // its key (16 + 6 per unit) and a 16-unit primitive.
      const schemas = { primitive: { types: ["string"] } };
      const key = "k".repeat(323);
      schemas.n0 = { properties: { [key]: "primitive" } };
      for (let i = 1; i <= 12; i++)
        schemas["n" + i] = {
          properties: { a: "n" + (i - 1), b: "n" + (i - 1) },
        };
      const ir = { schemas, endpoints: {} };
      const work = 4095 * 60 + 4096 * (48 + 6 * key.length);
      const symbol = {
        role: "model",
        owner: ["schema", "n12"],
        exportName: "Model",
        path: "p".repeat(8 * 1024 * 1024 - work - 64 - 5),
      };
      const plan = { symbols: [symbol] };
      expect(checkRenderWork(ir, plan)).toBe(true);
      symbol.path += "p";
      expect(checkRenderWork(ir, plan)).toBe(false);
    });
    test("100000 expanded nodes are admitted but not 100001", async () => {
      const doc = expanding(14, true);
      const properties = {};
      // Each referenced binary subtree costs 4 * 2^height - 2 nodes.
      // Six subtrees = 99988; response object, path parameter and
      // Problem declaration + message add four. Pad with eight leaves.
      for (const height of [3, 5, 7, 8, 13, 14])
        properties["tree" + height] = {
          $ref: "#/components/schemas/Pool/properties/n" + (14 - height),
        };
      for (let i = 0; i < 8; i++) properties["leaf" + i] = { type: "string" };
      response(doc, { type: "object", properties });
      const accepted = await generateDocument(doc, "json", [detail]);
      expect(accepted.ok, JSON.stringify(accepted.diagnostics)).toBe(true);
      properties.extra = { type: "string" };
      refused(
        await generateDocument(doc, "json", [detail]),
        "GEN_OUTPUT_LIMIT",
      );
    }, 30000);
    test("repeated inline literals share one pre-render work budget", async () => {
      const doc = expanding(8, true);
      const leaf = doc.components.schemas.Pool.properties.n8;
      // 256 occurrences including two quotes each = 1 Mi UTF-16 units.
      leaf.enum = ["x".repeat(4094)];
      const result = await generateDocument(doc, "json", [detail]);
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      expect(
        result.value.artifacts
          .find((a) => a.kind === "types")
          .content.split(leaf.enum[0]),
      ).toHaveLength(257);
      // Move 256 units into the parameter, then add exactly one unit.
      leaf.enum = ["x".repeat(4093)];
      const parameter = doc.paths[detail.source.path].parameters[0].schema;
      parameter.enum = ["y".repeat(254)];
      expect((await generateDocument(doc, "json", [detail])).ok).toBe(true);
      parameter.enum[0] += "y";
      refused(
        await generateDocument(doc, "json", [detail]),
        "GEN_OUTPUT_LIMIT",
      );
      delete parameter.enum;
      leaf.enum = ["x".repeat(4096)];
      refused(
        await generateDocument(doc, "json", [detail]),
        "GEN_OUTPUT_LIMIT",
      );
    });
    test("inline boundary accepts 64 expanded nodes", async () => {
      const result = await generateDocument(expanding(62), "json", [detail]);
      expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
      expect(
        result.value.artifacts.find((a) => a.kind === "types").content,
      ).toContain("export type GetItemData = string;");
      refused(
        await generateDocument(expanding(63), "json", [detail]),
        "GEN_OUTPUT_LIMIT",
      );
    });
  },
);
