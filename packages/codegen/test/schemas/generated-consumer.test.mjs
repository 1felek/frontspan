import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { emitSchemaArtifacts } from "../../src/schemas/index.js";
import { recursiveCases } from "../fixtures/recursive.js";
import { stageZod } from "./stage-zod.mjs";

const require = createRequire(import.meta.url);
const fixtures = JSON.parse(
  readFileSync(
    new URL("../expectations/optional-behavior.json", import.meta.url),
    "utf8",
  ),
);
const shared = "src/generated/shared/schemas.ts";
const catalog = "src/generated/catalog/schemas.ts";
const model = (name) =>
  JSON.stringify(["synthetic-trees", "trees.json", `/definitions/${name}`]);

function scenario() {
  const input = recursiveCases.reordered();
  const { schemas, endpoints } = input.ir;
  const tree = model("TreeNode");
  const branch = model("Branch");
  const open = model("Open");
  const typed = model("Typed");
  const leaf = schemas[tree].properties.id;
  const origin = schemas[tree].origin;
  schemas[open] = {
    id: open,
    origin,
    types: ["object"],
    properties: { id: leaf, child: open },
    required: ["id"],
  };
  schemas[typed] = {
    id: typed,
    origin,
    types: ["object"],
    additionalProperties: leaf,
  };
  for (const [id, name] of [
    [open, "Open"],
    [typed, "Typed"],
  ]) {
    endpoints[name] = {
      ...endpoints["catalog.read"],
      id: name,
      parameters: [],
      success: [
        {
          status: "200",
          media: [{ contentType: "application/json", schema: id }],
          headers: {},
        },
      ],
    };
  }
  const alias = model("CatalogTree");
  schemas[alias] = { id: alias, origin, ref: tree };
  endpoints["catalog.read"].success[0].media[0].schema = alias;
  const library = "src/generated/library/schemas.ts";
  return emitSchemaArtifacts(input, [
    { schemaId: tree, path: shared, exportName: "TreeNodeSchema" },
    { schemaId: branch, path: shared, exportName: "BranchSchema" },
    { schemaId: open, path: shared, exportName: "OpenSchema" },
    { schemaId: typed, path: shared, exportName: "TypedSchema" },
    {
      schemaId: alias,
      path: catalog,
      exportName: "CatalogTreeSchema",
      dependencies: [shared],
    },
    {
      dataEndpointId: "catalog.read",
      path: catalog,
      exportName: "ReadTreeDataSchema",
      dependencies: [shared],
    },
    {
      inputEndpointId: "catalog.read",
      path: catalog,
      exportName: "ReadTreeInputSchema",
      dependencies: [shared],
    },
    {
      dataEndpointId: "library.save",
      path: library,
      exportName: "SaveTreeDataSchema",
      dependencies: [shared],
    },
    {
      inputEndpointId: "library.save",
      path: library,
      exportName: "SaveTreeInputSchema",
      dependencies: [shared],
    },
  ]);
}

it("honors the independent unsupported-selection expectation before staging", () => {
  const fixture = fixtures.validation.find(
    ({ variant }) => variant === "unsupportedSelected",
  );
  expect(fixture).toBeDefined();
  const failed = emitSchemaArtifacts(recursiveCases[fixture.variant](), [
    { schemaId: model("TreeNode"), path: shared, exportName: "TreeNodeSchema" },
  ]);
  expect(failed).toEqual({
    ok: false,
    diagnostics: [
      expect.objectContaining({
        code: "GEN_UNSUPPORTED_SCHEMA",
        phase: "generate",
      }),
    ],
  });
});

it("compiles and executes generated ESM validators using only the approved Zod graph", () => {
  const result = scenario();
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  const temp = mkdtempSync(join(tmpdir(), "frontspan-zod-consumer-"));
  try {
    const write = (path, content) => {
      const file = join(temp, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, { flag: "wx" });
    };
    write("package.json", '{"private":true,"type":"module"}\n');
    stageZod(temp);
    for (const { path, content } of result.value) write(path, content);
    write(
      "consumer.ts",
      `
import { TreeNodeSchema, OpenSchema, TypedSchema } from "./src/generated/shared/schemas.js";
import { ReadTreeDataSchema, ReadTreeInputSchema } from "./src/generated/catalog/schemas.js";
import { SaveTreeDataSchema, SaveTreeInputSchema } from "./src/generated/library/schemas.js";
const tree = ReadTreeDataSchema.parse({ id: "root", state: "live", label: null, children: [] });
const label: string | null = tree.children?.[0]?.label ?? tree.label;
const note: string | undefined = tree.note;
const id: string = OpenSchema.parse({ id: "root", child: { id: "child" }, extra: { count: 1 } }).id;
const childId: string | undefined = OpenSchema.parse({ id: "root", child: { id: "child" } }).child?.id;
const extra: string | undefined = TypedSchema.parse({ key: "value" }).key;
const saved: ReturnType<typeof TreeNodeSchema.parse> = SaveTreeDataSchema.parse(tree);
// @ts-expect-error parsed response labels cannot be numbers
const wrong: number = SaveTreeDataSchema.parse(tree).label;
// @ts-expect-error parsed data with an absent optional key cannot be treated as having a required key
const requiredNote: { note: string } = saved;
const search: string | undefined = ReadTreeInputSchema.parse({ path: { id }, headers: { "x-view": "summary" } }).query?.search;
const savedLabel: string | null = SaveTreeInputSchema.parse({ body: tree }).body.label;
export { label, note, id, childId, extra, wrong, requiredNote, search, savedLabel };
`,
    );
    write(
      "verify.mjs",
      `
import assert from "node:assert/strict";
import * as validators from "./dist/src/generated/shared/schemas.js";
import { CatalogTreeSchema, ReadTreeDataSchema, ReadTreeInputSchema } from "./dist/src/generated/catalog/schemas.js";
import { SaveTreeDataSchema, SaveTreeInputSchema } from "./dist/src/generated/library/schemas.js";
import "./dist/consumer.js";
assert.throws(() => import.meta.resolve("zod"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
assert.throws(() => import.meta.resolve("zod/v4/core"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
for (const fixture of ${JSON.stringify(fixtures.validation.filter((fixture) => Object.hasOwn(fixture, "input")))}) {
  const schemas = fixture.model === "TreeNode" ? [validators.TreeNodeSchema, ReadTreeDataSchema, SaveTreeDataSchema] :
    fixture.shape?.additionalProperties === "string" ? [validators.TypedSchema] :
    fixture.shape?.additionalProperties === "absent or true" ? [validators.OpenSchema] : [];
  assert(schemas.length, fixture.case);
  for (const validator of schemas) {
    const result = validator.safeParse(fixture.input);
    assert.equal(result.success, fixture.valid, fixture.case);
    if (result.success) assert.deepEqual(result.data, fixture.output ?? fixture.input, fixture.case);
    else if (fixture.path) assert(result.error.issues.some(({ path, keys }) =>
      JSON.stringify(path) === JSON.stringify(fixture.path) ||
      (keys ?? []).some((key) => JSON.stringify([...path, key]) === JSON.stringify(fixture.path))), fixture.case);
  }
}
const good = { id: "root", state: "live", label: null };
assert.equal(CatalogTreeSchema.safeParse(good).success, true);
const grouped = { path: { id: "root" }, headers: { "x-view": "summary" } };
assert.deepEqual(ReadTreeInputSchema.parse(grouped), grouped);
assert.equal(ReadTreeInputSchema.safeParse({ path: grouped.path }).success, false);
assert.equal(ReadTreeInputSchema.safeParse({ ...grouped, query: { search: null } }).success, false);
assert.equal(ReadTreeInputSchema.safeParse({ ...grouped, query: { unknown: "value" } }).success, false);
assert.equal(ReadTreeInputSchema.safeParse({ ...grouped, path: { id: 1 } }).success, false);
assert.deepEqual(SaveTreeInputSchema.parse({ body: good }), { body: good });
assert.equal(SaveTreeInputSchema.safeParse({}).success, false);
assert.equal(SaveTreeInputSchema.safeParse({ body: { ...good, label: 1 } }).success, false);
assert.equal(validators.TreeNodeSchema.safeParse({ ...good, note: undefined }).success, false);
assert.equal(validators.OpenSchema.safeParse(JSON.parse('{"id":"root","__proto__":{}}')).success, false);
const openTree = { id: "root", child: { id: "child", arbitrary: [1, null] } };
assert.deepEqual(validators.OpenSchema.parse(openTree), openTree);
assert.equal(validators.OpenSchema.safeParse({ id: "root", child: {} }).success, false);
let depth64 = { id: "leaf" };
for (let depth = 1; depth < 64; depth++) depth64 = { id: "node", child: depth64 };
assert.equal(validators.OpenSchema.safeParse(depth64).success, true);
assert.equal(validators.OpenSchema.safeParse({ id: "too deep", child: depth64 }).success, false);
const cyclic = { ...good, children: [] };
cyclic.children.push(cyclic);
assert.equal(validators.TreeNodeSchema.safeParse(cyclic).success, false);
`,
    );
    const compiler = require.resolve("typescript/bin/tsc");
    expect(require("typescript/package.json").version).toBe("6.0.3");
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          strict: true,
          module: "NodeNext",
          verbatimModuleSyntax: true,
          target: "ES2024",
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          noEmitOnError: true,
          types: [],
          rootDir: ".",
          outDir: "dist",
        },
        files: ["consumer.ts"],
      }),
    );
    for (const args of [
      [compiler, "--project", "tsconfig.json", "--pretty", "false"],
      ["--no-strip-types", "verify.mjs"],
    ]) {
      try {
        execFileSync(process.execPath, args, {
          cwd: temp,
          encoding: "utf8",
          timeout: 25_000,
          env: { NODE_DISABLE_COMPILE_CACHE: "1" },
        });
      } catch (error) {
        throw new Error(
          [error.message, error.stdout, error.stderr]
            .filter(Boolean)
            .join("\n"),
          { cause: error },
        );
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
