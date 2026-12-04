import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import { fileURLToPath, URL } from "node:url";
import { test } from "vitest";
import { generateDirectServices } from "../../src/services/generate.js";
import { serviceFixtures } from "./fixtures.js";

const httpRoot = new URL("../../../http/", import.meta.url);
const manifest = new URL("../../../../package.json", import.meta.url);
const require = createRequire(manifest);

function unwrap(outcome) {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
  return outcome.value;
}

test("the integrated pipeline emits nothing when a selected service lacks mandatory admission", () => {
  const f = serviceFixtures();
  f.admissions.delete("widgets.readWidget");
  const result = generateDirectServices(f.input, f.endpointIds, f.admissions);
  assert.equal(result.ok, false);
  assert.equal("value" in result, false);
  assert(
    result.diagnostics.some(
      ({ phase, severity }) => phase === "generate" && severity === "error",
    ),
  );
});

test("finalized services compile and execute against the real private Fetch runtime", () => {
  const f = serviceFixtures();
  const artifacts = unwrap(
    generateDirectServices(f.input, f.endpointIds, f.admissions),
  );
  const pin = JSON.parse(readFileSync(manifest, "utf8")).devDependencies
    .typescript;
  assert.equal(require("typescript/package.json").version, pin);
  const compiler = require.resolve("typescript/bin/tsc");
  const temp = mkdtempSync(join(tmpdir(), "frontspan-generated-services-"));
  try {
    const node = (...args) => {
      const result = spawnSync(process.execPath, args, {
        cwd: temp,
        timeout: 20_000,
        encoding: "utf8",
      });
      if (result.error) throw result.error;
      assert.equal(
        result.status,
        0,
        `${args.join(" ")} failed:
${result.stdout}${result.stderr}`,
      );
    };
    // Resolve the actual package exports; the compiler puts declarations and JS
    // into the disposable install without modifying the HTTP workspace.
    const runtime = join(temp, "node_modules/@frontspan/http");
    mkdirSync(runtime, { recursive: true });
    copyFileSync(
      new URL("package.json", httpRoot),
      join(runtime, "package.json"),
    );
    node(
      compiler,
      "--project",
      fileURLToPath(new URL("tsconfig.json", httpRoot)),
      "--outDir",
      join(runtime, "dist"),
      "--pretty",
      "false",
    );
    const files = [
      { path: "package.json", content: '{"private":true,"type":"module"}' },
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: {
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            noEmitOnError: true,
            verbatimModuleSyntax: true,
            types: [],
            target: "ES2024",
            module: "NodeNext",
            outDir: "out",
          },
          files: ["consumer.ts"],
        }),
      },
      {
        path: "consumer.ts",
        content: readFileSync(
          new URL("./runtime.consumer.ts.txt", import.meta.url),
          "utf8",
        ),
      },
      ...artifacts,
    ];
    for (const { path, content } of files) {
      const absolute = join(temp, path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content, { flag: "wx" });
    }
    node(compiler, "--project", "tsconfig.json", "--pretty", "false");
    node("--no-strip-types", join(temp, "out", "consumer.js"));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 35_000);
