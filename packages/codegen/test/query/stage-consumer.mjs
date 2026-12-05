import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const require = createRequire(import.meta.url);
const http = new URL("../../../http/", import.meta.url);

function pinnedManifest(from, name, version) {
  const file = from.resolve(`${name}/package.json`);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version, `Expected the exact pin for ${name}`);
  return file;
}

function stageDependencies(temp) {
  const reactQuery = pinnedManifest(
    require,
    "@tanstack/react-query",
    "5.108.4",
  );
  const fromReactQuery = createRequire(reactQuery);
  const react = pinnedManifest(require, "react", "19.3.1");
  assert.equal(pinnedManifest(fromReactQuery, "react", "19.3.1"), react);
  const reactTypes = pinnedManifest(require, "@types/react", "19.3.3");
  for (const [name, manifest] of [
    ["@tanstack/react-query", reactQuery],
    [
      "@tanstack/query-core",
      pinnedManifest(fromReactQuery, "@tanstack/query-core", "5.108.4"),
    ],
    ["react", react],
    ["@types/react", reactTypes],
    ["csstype", pinnedManifest(createRequire(reactTypes), "csstype", "3.2.4")],
    ["zod", pinnedManifest(require, "zod", "4.6.7")],
  ]) {
    const target = join(temp, "node_modules", name);
    mkdirSync(dirname(target), { recursive: true });
    // Keep the resolved package's published files and exports, but never pull
    // in any nested installation. The verified peers share this one stage.
    cpSync(dirname(manifest), target, {
      recursive: true,
      filter: (path) =>
        basename(path) !== "node_modules" || path === dirname(manifest),
    });
  }
}

export function runQueryConsumer(
  artifacts,
  { source, denyNetwork = false } = {},
) {
  pinnedManifest(require, "typescript", "6.0.3");
  const compiler = require.resolve("typescript/bin/tsc");
  const temp = mkdtempSync(join(tmpdir(), "frontspan-query-consumer-"));
  try {
    function node(phase, ...args) {
      const sandbox = denyNetwork && phase === "Compiled ESM consumer";
      const command = sandbox ? "/usr/bin/sandbox-exec" : process.execPath;
      const argv = sandbox
        ? [
            "-p",
            "(version 1) (allow default) (deny network*) (deny file-write*)",
            process.execPath,
            ...args,
          ]
        : args;
      const result = spawnSync(command, argv, {
        cwd: temp,
        env: { NODE_DISABLE_COMPILE_CACHE: "1" },
        encoding: "utf8",
        timeout: 15_000,
      });
      if (result.error)
        throw new Error(`${phase}: ${result.error.message}`, {
          cause: result.error,
        });
      assert.equal(
        result.status,
        0,
        `${phase} failed\n${result.stdout}${result.stderr}`,
      );
    }
    function write(path, content) {
      const file = join(temp, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, { flag: "wx" });
    }
    stageDependencies(temp);
    const runtime = join(temp, "node_modules/@frontspan/http");
    mkdirSync(runtime, { recursive: true });
    copyFileSync(new URL("package.json", http), join(runtime, "package.json"));
    node(
      "HTTP compilation",
      compiler,
      "--project",
      fileURLToPath(new URL("tsconfig.json", http)),
      "--outDir",
      join(runtime, "dist"),
      "--pretty",
      "false",
    );

    write("package.json", '{"private":true,"type":"module"}\n');
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          noEmitOnError: true,
          verbatimModuleSyntax: true,
          types: [],
          target: "ES2024",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          resolveJsonModule: true,
          rootDir: ".",
          outDir: "dist",
        },
        files: ["consumer.ts", ...artifacts.map(({ path }) => path)],
      }),
    );
    for (const { path, content } of artifacts) {
      assert(
        /^src\/generated\/(?:[\w-]+\/)*[\w-]+\.ts$/u.test(path),
        `Unexpected artifact path: ${path}`,
      );
      write(path, content);
    }
    write(
      "consumer.ts",
      source ??
        readFileSync(
          new URL("./runtime.consumer.ts.txt", import.meta.url),
          "utf8",
        ),
    );
    if (source === undefined)
      write(
        "controls.json",
        readFileSync(new URL("./controls.json", import.meta.url), "utf8"),
      );
    node(
      "Strict NodeNext consumer compilation",
      compiler,
      "--project",
      "tsconfig.json",
      "--pretty",
      "false",
    );
    node("Compiled ESM consumer", "--no-strip-types", "dist/consumer.js");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
