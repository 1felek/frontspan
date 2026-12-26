import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, expect, test } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
let consumer;

beforeAll(() => {
  // Build an isolated distribution so this suite can run before the workspace build.
  consumer = mkdtempSync(join(tmpdir(), "frontspan-core-exports-"));
  const installed = join(consumer, "node_modules", "@frontspan", "core");
  mkdirSync(installed, { recursive: true });
  copyFileSync(
    join(packageRoot, "package.json"),
    join(installed, "package.json"),
  );
  execFileSync(process.execPath, [tsc, "--outDir", join(installed, "dist")], {
    cwd: packageRoot,
    stdio: "inherit",
  });
}, 15_000);

afterAll(() => {
  if (consumer) rmSync(consumer, { force: true, recursive: true });
});

test("clean Core emission excludes the private runtime preflight from carrier inputs", () => {
  const dist = join(consumer, "node_modules", "@frontspan", "core", "dist");
  const files = readdirSync(dist, { recursive: true });
  expect(files).toContain("sync-journal.mjs");
  expect(
    files.filter((file) =>
      /runtime-preflight|synthetic|runtime-transition/u.test(file),
    ),
  ).toEqual([]);
});

test("Node ESM consumers get strict JSON only from the dedicated subpath", () => {
  const script = `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import * as core from "@frontspan/core";
    import * as strictJson from "@frontspan/core/strict-json";

    assert.deepEqual(Object.keys(core), []);
    assert.deepEqual(Object.keys(strictJson), ["StrictJsonError", "parseStrictJson"]);
    const { StrictJsonError, parseStrictJson } = strictJson;
    const value = parseStrictJson('{"item":42}');
    assert.equal(value.item, 42);
    assert.equal(Object.getPrototypeOf(value), null);
    assert.throws(() => parseStrictJson('[0,{"private-key":[{"duplicate":"private-value","duplicate":0}]}]'), (error) => {
      assert.ok(error instanceof StrictJsonError);
      assert.equal(error.code, "CFG_DUPLICATE_KEY");
      assert.equal(error.message, "Duplicate JSON object key.");
      assert.equal(error.pointer, "/1");
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.throws(() => createRequire(import.meta.url)("@frontspan/core/strict-json"), {
      code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
    });
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: consumer,
  });
});

test("first generation is not a package subpath or part of Sync", () => {
  const script = `
    import assert from "node:assert/strict";
    import * as sync from "@frontspan/core/sync-transaction";
    assert.deepEqual(Object.keys(sync), [
      "applySyncPlan", "applySyncRecovery", "prepareSyncApply", "previewSyncRecovery",
    ]);
    for (const subpath of ["first-generation", "dist/first-generation-api.js", "dist/sync-journal.mjs"]) {
      await assert.rejects(import("@frontspan/core/" + subpath), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: consumer,
  });
});

test("NodeNext consumers can use the package's IR and strict JSON declarations", () => {
  const entry = join(consumer, "consumer.mts");
  writeFileSync(
    entry,
    `
      import type {
        ContractIR, Diagnostic, ExposedContract, HttpMethod, Id, Json, Media, Origin,
        Parameter, Pointer, Primitive, Response, SchemaId, SchemaNode,
        SecurityAlternative, SecurityScheme, SourceContract, SourceOperation, ValueRef,
      } from "@frontspan/core";
      import { parseStrictJson, StrictJsonError } from "@frontspan/core/strict-json";

      const raw: unknown = parseStrictJson("{}");
      const origin: Origin = {
        resourceId: "catalog", documentId: "catalog.json", pointer: "", sourceVersion: "3.1.2",
      };
      const schema: SchemaNode = { id: "item", origin, ref: "item", types: ["object"] };
      const ir: ContractIR = { irVersion: 1, sources: {}, schemas: { item: schema }, endpoints: {} };
      const diagnostic: Diagnostic = {
        code: "IR_UNSUPPORTED_KEYWORD", severity: "warning", phase: "normalize",
        message: "Unsupported synthetic keyword.", schemaId: schema.id,
      };
      const error = new StrictJsonError("CFG_INVALID_JSON", "");
    `,
  );
  execFileSync(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--module",
      "NodeNext",
      entry,
    ],
    {
      cwd: consumer,
      stdio: "inherit",
    },
  );
}, 15_000);

test("NodeNext CommonJS consumers cannot type-check imports of the ESM-only subpath", () => {
  const entry = join(consumer, "commonjs.cts");
  writeFileSync(
    entry,
    'import strictJson = require("@frontspan/core/strict-json");\nvoid strictJson;\n',
  );
  const program = ts.createProgram([entry], {
    module: ts.ModuleKind.NodeNext,
    strict: true,
    noEmit: true,
    types: [],
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  expect(diagnostics.map(({ code }) => code)).toEqual([2307]);
  expect(String(diagnostics[0].messageText)).toContain(
    "@frontspan/core/strict-json",
  );
});

test("browser-style bundler resolution sees root types but not strict JSON", () => {
  function resolve(name) {
    return ts.resolveModuleName(
      name,
      join(consumer, "browser.mts"),
      {
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ["browser"],
      },
      ts.sys,
    ).resolvedModule;
  }

  expect(resolve("@frontspan/core")?.extension).toBe(ts.Extension.Dts);
  expect(resolve("@frontspan/core/strict-json")).toBeUndefined();
});
