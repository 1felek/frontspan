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
import { planDirectServices, planGeneration } from "../../src/plan/index.js";
import { addSchemaArtifacts } from "../../src/plan/schemas.js";
import { generateValidatedDirectServices } from "../../src/schemas/generate.js";
import { directOperationDigest } from "../../src/services/admission.js";
import { renderDirectServices } from "../../src/services/index.js";
import { recursiveCases } from "../fixtures/recursive.js";
import { stageZod } from "./stage-zod.mjs";

const require = createRequire(import.meta.url);
const runtime = fileURLToPath(new URL("../../../http/", import.meta.url));

function usable(outcome) {
  expect(outcome.ok, JSON.stringify(outcome.diagnostics)).toBe(true);
  return outcome.value;
}

it("binds generated validators to generated services through the real Fetch runtime", () => {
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
    parameters: read.parameters.filter(
      ({ in: location }) => location === "path",
    ),
    success: [
      {
        status: "200",
        headers: {},
        media: [{ contentType: "application/json", schema: "typedExtras" }],
      },
    ],
  };
  const source = input.ir.sources[save.source.resourceId];
  function addOperation(endpoint, method, path) {
    const id = JSON.stringify([source.resourceId, method, path]);
    source.operations[id] = {
      id,
      method,
      path,
      tags: [],
      origin,
      parameters: endpoint.parameters,
      responses: endpoint.success,
      security: [],
      ...(endpoint.request === undefined ? {} : { request: endpoint.request }),
    };
    endpoint.source = { resourceId: source.resourceId, operationId: id };
  }
  addOperation(
    input.ir.endpoints["catalog.readTyped"],
    "GET",
    "/catalog/typed/{id}",
  );
  addOperation(input.ir.endpoints["library.finish"], "POST", "/library/finish");
  const endpointIds = ["library.save", "library.finish", "catalog.readTyped"];
  function authority() {
    // Fixture-only proof for these explicitly permitted operations; never infer policy from Swagger.
    const policyDigest = `sha256:${"e".repeat(64)}`;
    const { inputDigest } = usable(planGeneration(input));
    return {
      policyDigest,
      admissions: new Map(
        endpointIds.map((id) => {
          const endpoint = input.ir.endpoints[id];
          const { method, path } =
            source.operations[endpoint.source.operationId];
          return [
            id,
            {
              inputDigest,
              policyDigest,
              operationDigest: directOperationDigest(input.ir, endpoint),
              policyRef: endpoint.policyRef,
              access: "public-direct",
              source: {
                ...endpoint.source,
                method,
                path,
                swaggerBasePath: "/",
              },
              mandatoryChecks:
                endpoint.responseKind === "empty"
                  ? "input"
                  : "input-and-json-data",
            },
          ];
        }),
      ),
    };
  }
  const admissible = authority();
  const missing = generateValidatedDirectServices(input, endpointIds, {
    ...admissible,
    admissions: new Map(),
  });
  expect(missing).toMatchObject({
    ok: false,
    diagnostics: [expect.objectContaining({ code: "GEN_SERVICE_UNSUPPORTED" })],
  });
  expect(missing).not.toHaveProperty("value");
  const servicePlan = usable(
    planDirectServices(input, endpointIds, admissible),
  );
  const withValidators = usable(
    addSchemaArtifacts(input, servicePlan.plan),
  ).plan;
  const incomplete = {
    ...withValidators,
    symbols: withValidators.symbols.filter(
      ({ owner, role }) =>
        owner[1] !== "library.save" || role !== "data-schema",
    ),
  };
  const missingValidator = renderDirectServices(
    input,
    servicePlan.typePlan,
    servicePlan.targets,
    admissible,
    incomplete,
  );
  expect(missingValidator).toMatchObject({
    ok: false,
    diagnostics: [
      expect.objectContaining({ code: "GEN_SERVICE_PLAN_INVALID" }),
    ],
  });
  expect(missingValidator).not.toHaveProperty("value");
  const generated = usable(
    generateValidatedDirectServices(input, endpointIds, admissible),
  );
  expect(
    generateValidatedDirectServices(
      input,
      endpointIds.toReversed(),
      admissible,
    ),
  ).toEqual({ ok: true, value: generated, diagnostics: [] });
  const root = input.generatedRoot;
  expect(
    generated.find(({ path }) => path === `${root}/library/index.ts`),
  ).toMatchObject({
    kind: "barrel",
    dependencies: [
      `${root}/library/schemas.ts`,
      `${root}/library/service.ts`,
      `${root}/library/types.ts`,
    ],
  });
  expect(
    generated.find(({ path }) => path === `${root}/library/service.ts`),
  ).toMatchObject({
    kind: "service",
    dependencies: [`${root}/library/schemas.ts`, `${root}/library/types.ts`],
  });
  expect(
    generated.find(({ path }) => path === `${root}/catalog/service.ts`).content,
  ).not.toMatch(/bindReadTree|https?:/u);
  const libraryService = generated.find(
    ({ path }) => path === `${root}/library/service.ts`,
  ).content;
  expect(libraryService).toContain('from "./schemas.js"');
  expect(libraryService).toContain(
    ".FinishTreeInputSchema.safeParse(value).success",
  );
  expect(libraryService).toContain(
    ".SaveTreeDataSchema.safeParse(value).success",
  );
  expect(libraryService).not.toMatch(
    /FinishTreeDataSchema|binding.checkInput|binding.checkData/u,
  );
  // Test a constraint that type emission can describe but the approved validator slice cannot enforce.
  schemas.typedExtras.constraints = { minProperties: 2 };
  const unsupported = generateValidatedDirectServices(
    input,
    endpointIds,
    authority(),
  );
  expect(unsupported).toMatchObject({
    ok: false,
    diagnostics: [
      expect.objectContaining({ code: "GEN_ZOD_UNSUPPORTED_SCHEMA" }),
    ],
  });
  expect(unsupported).not.toHaveProperty("value");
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
import type { ApiError, ApiResponse } from "@frontspan/http";
import { library, catalog } from "./src/generated/index.js";
import type { SaveTreeData } from "./src/generated/library/index.js";
import { SaveTreeInputSchema, SaveTreeDataSchema } from "./src/generated/library/index.js";

import { ReadTypedDataSchema, type ReadTypedData } from "./src/generated/catalog/index.js";
// @ts-expect-error A bodyless endpoint has no result validator.
import type { FinishTreeDataSchema } from "./src/generated/library/index.js";

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const typed: ReadTypedData = ReadTypedDataSchema.parse({ id: "record", flag: false, extra: "present" });
check(typed.extra === "present" && typed.flag === false, "Generated catchall lost a value");
check(!ReadTypedDataSchema.safeParse({ id: "record", extra: 1 }).success, "Generated catchall widened validation");
const readTyped = catalog.bindReadTyped({
  origin: "https://api.example.test",
}, async (url, init) => {
  check(url === "https://api.example.test/catalog/typed/record" && init?.method === "GET", "Unexpected read");
  return new Response(JSON.stringify(typed), { headers: { "content-type": "application/json" } });
});
const readResult: ApiResponse<ReadTypedData> = await readTyped({path: {id: "record"}});
check(readResult.data.extra === "present", "Generated read did not preserve validated data");
const good: SaveTreeData = { id: "root", label: null, state: "live", children: [{ id: "leaf", label: "Leaf", state: "draft" }] };
let response: unknown = good;
let requests = 0;
let wireBody: BodyInit | null | undefined;
check(SaveTreeInputSchema.safeParse({ body: good }).success, "Generated schema rejected valid input");
check(SaveTreeDataSchema.safeParse(good).success, "Generated schema rejected valid data");
const origin = "https://api.example.test";
const save = library.bindSaveTree({
  origin,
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
const finish = library.bindFinishTree({
  origin,
}, async () => {
  emptyRequests++;
  const empty = new Response(null, { status: 204 });
  Object.defineProperty(empty, "body", { get() { throw new Error("204 body was read"); } });
  return empty;
});
// @ts-expect-error The combined binder does not accept a caller-provided checker.
const attemptedOverride = library.bindFinishTree({ origin, checkInput: () => true }, async () => {
  throw new Error("invalid input reached injected Fetch");
});
// @ts-expect-error The mandatory allocated predicate still runs on the supplied data.
await rejects(attemptedOverride({ body: {} }), "INVALID_INPUT", null, "The operation or request input is invalid.");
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
