import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";
import { generateSchemas } from "../../src/schemas/generate.js";
import { recursiveCases } from "../fixtures/recursive.js";
import { stageZod } from "./stage-zod.mjs";

const require = createRequire(import.meta.url);
const runtime = fileURLToPath(new URL("../../../http/", import.meta.url));

function usable(outcome) {
  expect(outcome.ok, JSON.stringify(outcome.diagnostics)).toBe(true);
  return outcome.value;
}

it("rejects invalid generated input and response through the actual shared Fetch runtime", () => {
  const input = recursiveCases.reordered();
  const save = input.ir.endpoints["library.save"];
  input.ir.endpoints["library.finish"] = {
    ...save,
    id: "library.finish",
    name: "finishTree",
    success: [{ status: "204", media: [], headers: {} }],
    responseKind: "empty",
  };
  const origin = Object.values(input.ir.schemas).find(
    ({ origin }) => origin.pointer === "/definitions/TreeNode",
  ).origin;
  const schemas = input.ir.schemas;
  schemas.syntheticId = {
    id: "syntheticId",
    types: ["string"],
    origin: { ...origin, pointer: "/inline/id" },
  };
  schemas.syntheticFlag = {
    id: "syntheticFlag",
    types: ["boolean"],
    origin: { ...origin, pointer: "/inline/flag" },
  };
  schemas.typedExtras = {
    id: "typedExtras",
    types: ["object"],
    origin: { ...origin, pointer: "/definitions/TypedExtras" },
    required: ["id"],
    properties: { id: "syntheticId", flag: "syntheticFlag" },
    additionalProperties: "syntheticId",
  };
  const read = input.ir.endpoints["catalog.read"];
  input.ir.endpoints["catalog.readTyped"] = {
    ...read,
    id: "catalog.readTyped",
    name: "readTyped",
    success: [
      {
        status: "200",
        headers: {},
        media: [{ contentType: "application/json", schema: "typedExtras" }],
      },
    ],
  };
  const generated = usable(generateSchemas(input));
  expect(
    generated.find(({ path }) => path.endsWith("/library/schemas.ts")),
  ).toMatchObject({
    kind: "schemas",
    dependencies: [`${input.generatedRoot}/shared/schemas.ts`],
  });
  expect(
    generated.find(({ path }) => path.endsWith("/shared/schemas.ts")),
  ).toMatchObject({
    kind: "schemas",
    dependencies: [],
  });
  const temp = mkdtempSync(join(tmpdir(), "frontspan-schema-fetch-"));
  const compiler = require.resolve("typescript/bin/tsc");
  expect(require("typescript/package.json").version).toBe("6.0.3");
  const node = (...args) => {
    try {
      return execFileSync(process.execPath, args, {
        cwd: temp,
        encoding: "utf8",
        timeout: 25_000,
        env: { NODE_DISABLE_COMPILE_CACHE: "1" },
      });
    } catch (error) {
      throw new Error(
        [error.message, error.stdout, error.stderr].filter(Boolean).join("\n"),
        { cause: error },
      );
    }
  };
  const write = (path, content) => {
    const file = join(temp, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: "wx" });
  };
  try {
    const installed = join(temp, "node_modules", "@frontspan", "http");
    mkdirSync(installed, { recursive: true });
    copyFileSync(
      join(runtime, "package.json"),
      join(installed, "package.json"),
    );
    node(
      compiler,
      "--project",
      join(runtime, "tsconfig.json"),
      "--outDir",
      join(installed, "dist"),
    );
    stageZod(temp);
    write("package.json", '{"private":true,"type":"module"}\n');
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          target: "ES2024",
          module: "NodeNext",
          verbatimModuleSyntax: true,
          noEmitOnError: true,
          types: [],
          rootDir: ".",
          outDir: "dist",
        },
        files: ["consumer.ts"],
      }),
    );
    for (const { path, content } of generated) write(path, content);
    write(
      "consumer.ts",
      `
import { bindDirectOperation, type ApiError, type ApiResponse } from "@frontspan/http";
import type { FinishTreeInput, SaveTreeInput, SaveTreeData } from "./src/generated/library/index.js";
import { FinishTreeInputSchema, SaveTreeInputSchema, SaveTreeDataSchema } from "./src/generated/library/index.js";

import { ReadTypedDataSchema, type ReadTypedData } from "./src/generated/catalog/index.js";
// @ts-expect-error A bodyless endpoint has no result validator.
import type { FinishTreeDataSchema } from "./src/generated/library/index.js";

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const typed: ReadTypedData = ReadTypedDataSchema.parse({ id: "record", flag: false, extra: "present" });
check(typed.extra === "present" && typed.flag === false, "Generated catchall lost a value");
check(!ReadTypedDataSchema.safeParse({ id: "record", extra: 1 }).success, "Generated catchall widened validation");
const good: SaveTreeData = { id: "root", label: null, state: "live", children: [{ id: "leaf", label: "Leaf", state: "draft" }] };
let response: unknown = good;
let requests = 0;
let wireBody: BodyInit | null | undefined;
check(SaveTreeInputSchema.safeParse({ body: good }).success, "Generated schema rejected valid input");
check(SaveTreeDataSchema.safeParse(good).success, "Generated schema rejected valid data");
// Fixture glue until #65's service emitter consumes the generated validation inventory.
const save = bindDirectOperation<SaveTreeInput, SaveTreeData>({
  access: "public-direct", origin: "https://api.example.test", method: "POST", path: "/library/trees",
  checkInput: (value): value is SaveTreeInput => SaveTreeInputSchema.safeParse(value).success,
  success: { kind: "json", status: 201, checkData: (value): value is SaveTreeData => SaveTreeDataSchema.safeParse(value).success },
}, async (url, init) => {
  requests++;
  check(url === "https://api.example.test/library/trees" && init?.method === "POST", "Unexpected request");
  wireBody = init.body;
  return new Response(JSON.stringify(response), { status: 201, headers: { "content-type": "application/json" } });
});

async function rejects(operation: Promise<unknown>, code: string, status: number | null, message: string) {
  try { await operation; } catch (error) {
    const failure = error as ApiError;
    check(error instanceof Error && failure.code === code && failure.status === status && failure.message === message && failure.retryable === false, "Unexpected normalized failure");
    check(failure.fieldErrors === undefined && !failure.message.includes("must-not-leak"), "Validator details escaped the boundary");
    return;
  }
  throw new Error("Expected mandatory validation to reject");
}
const result: ApiResponse<SaveTreeData> = await save({ body: good });
check(result.data.children?.[0]?.label === "Leaf" && result.data.label === null, "Valid result changed");
check(wireBody === JSON.stringify(good), "Valid request changed");
const before = requests;
await rejects(save({ body: { ...good, children: [
  // @ts-expect-error Required nullable label cannot be omitted in a recursive child.
  { id: "leaf", state: "draft" },
] } }), "INVALID_INPUT", null, "The operation or request input is invalid.");
check(requests === before, "Invalid request reached Fetch");
response = { ...good, label: ["must-not-leak"] };
await rejects(save({ body: good }), "INVALID_RESPONSE", 201, "The upstream response did not match the operation.");
check(requests === before + 1, "Invalid response was retried");
response = { ...good, extra: "must-not-leak" };
await rejects(save({ body: good }), "INVALID_RESPONSE", 201, "The upstream response did not match the operation.");

let emptyRequests = 0;
const finish = bindDirectOperation<FinishTreeInput>({
  access: "public-direct", origin: "https://api.example.test", method: "POST", path: "/library/finish",
  checkInput: (value): value is FinishTreeInput => FinishTreeInputSchema.safeParse(value).success,
  success: { kind: "empty", status: 204 },
}, async () => {
  emptyRequests++;
  const empty = new Response(null, { status: 204 });
  Object.defineProperty(empty, "body", { get() { throw new Error("204 body was read"); } });
  return empty;
});
const empty: void = await finish({ body: good });
check(empty === undefined && emptyRequests === 1, "Expected a bodyless result");
// @ts-expect-error Bodyless success does not waive the mandatory input schema.
await rejects(finish({ body: { id: "root", state: "live" } }), "INVALID_INPUT", null, "The operation or request input is invalid.");
check(emptyRequests === 1, "Invalid bodyless operation reached Fetch");
`,
    );
    node(compiler, "--project", "tsconfig.json", "--pretty", "false");
    node("--no-strip-types", "dist/consumer.js");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 35_000);
