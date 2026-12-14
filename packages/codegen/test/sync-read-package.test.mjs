import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");
const coreDist = dirname(
  fileURLToPath(import.meta.resolve("@frontspan/core/config")),
);

function closure(root, entries, external) {
  const visited = new Set();
  function visit(file) {
    if (visited.has(file)) return;
    expect(file).not.toMatch(
      /(?:transaction|journal|writer|workflow|importer|openapi|recovery|apply)/u,
    );
    visited.add(file);
    const input = readFileSync(join(root, file), "utf8");
    if (file.endsWith(".json")) return;
    const { importedFiles, referencedFiles, typeReferenceDirectives } =
      ts.preProcessFile(input, true, true);
    for (const { fileName } of [
      ...importedFiles,
      ...referencedFiles,
      ...typeReferenceDirectives,
    ]) {
      if (!fileName.startsWith(".")) {
        expect(external).toContain(fileName);
        continue;
      }
      const specifier = /\.d\.[m]?ts$/u.test(file)
        ? fileName.replace(/\.mjs$/u, ".d.mts").replace(/\.js$/u, ".d.ts")
        : fileName;
      const dependency = relative(
        root,
        resolve(root, dirname(file), specifier),
      );
      expect(dependency.startsWith("../")).toBe(false);
      visit(dependency);
    }
  }
  entries.forEach(visit);
  return [...visited].sort();
}

test("only the audited Node ESM read closure is packable and resolves for consumers", () => {
  const scratch = mkdtempSync(join(tmpdir(), "frontspan-sync-read-"));
  try {
    const installed = join(scratch, "node_modules", "@frontspan", "codegen");
    const emitted = join(scratch, "build", "dist");
    const manifestPath = join(packageRoot, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    execFileSync(process.execPath, [tsc, "--outDir", emitted], {
      cwd: packageRoot,
      stdio: "inherit",
    });
    const builtins = [
      "node:buffer",
      "node:crypto",
      "node:fs",
      "node:fs/promises",
      "node:path",
      "node:process",
      "node:url",
      "node:util",
    ];
    expect(manifest.dependencies).toEqual({
      "@frontspan/core": "workspace:*",
      typescript: "6.0.3",
    });
    expect(manifest.files).toEqual(
      closure(
        join(scratch, "build"),
        ["dist/sync-read.js", "dist/sync-read.d.ts"],
        [
          ...builtins,
          "@frontspan/core",
          "@frontspan/core/config",
          "@frontspan/core/strict-json",
          "typescript",
        ],
      ),
    );
    closure(
      coreDist,
      [
        "index.js",
        "index.d.ts",
        "load-config.js",
        "load-config.d.ts",
        "strict-json.js",
        "strict-json.d.ts",
      ],
      builtins,
    );
    for (const file of manifest.files) {
      const target = join(installed, file);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(scratch, "build", file), target);
    }
    copyFileSync(manifestPath, join(installed, "package.json"));
    symlinkSync(dirname(coreDist), join(installed, "..", "core"), "junction");
    symlinkSync(
      dirname(require.resolve("typescript/package.json")),
      join(scratch, "node_modules", "typescript"),
      "junction",
    );
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import { createRequire } from "node:module";
      import * as sync from "@frontspan/codegen/sync-read";
      assert.deepEqual(Object.keys(sync), ["checkOfflineSync", "previewOfflineSync"]);
      assert.throws(() => createRequire(import.meta.url)("@frontspan/codegen/sync-read"), {
        code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
      });
      for (const name of ["@frontspan/codegen", "@frontspan/codegen/dist/sync/read.js"]) {
        await assert.rejects(import(name), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
      }
    `,
      ],
      { cwd: scratch },
    );
    const importer = join(scratch, "consumer.mts");
    writeFileSync(
      importer,
      `
      import { inspectRevision } from "@frontspan/core/config";
      import {
        checkOfflineSync, previewOfflineSync, type CheckOfflineSyncInput, type CheckOfflineSyncResult,
        type PreviewOfflineSyncInput, type PreviewOfflineSyncResult, type ReplaySettings, type ReplaySide,
      } from "@frontspan/codegen/sync-read";
      declare const settings: ReplaySettings;
      const captureBaseline = (): ReplaySide => ({ lockBytes: new Uint8Array(), snapshots: new Map(), settings });
      const check: CheckOfflineSyncInput = { root: ".", options: { evidence: [] }, captureBaseline };
      const preview: PreviewOfflineSyncInput = { ...check, captureCandidate: captureBaseline };
      const a: CheckOfflineSyncResult = await checkOfflineSync(check);
      const b: PreviewOfflineSyncResult = await previewOfflineSync(preview);
      if (!a.ok) { const reason: "invalid-baseline" | "ownership-conflict" | "stale" = a.reason; }
      if (b.ok) { const artifact: string | undefined = b.impact.artifacts[0]; }
      await inspectRevision(check.root, check.options);
    `,
    );
    writeFileSync(
      join(scratch, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          strict: true,
          noEmit: true,
          types: [],
        },
        files: ["consumer.mts"],
      }),
    );
    execFileSync(process.execPath, [tsc, "-p", scratch], { stdio: "inherit" });

    const browser = ts.resolveModuleName(
      "@frontspan/codegen/sync-read",
      importer,
      {
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        customConditions: ["browser"],
      },
      ts.sys,
    );
    expect(browser.resolvedModule).toBeUndefined();
    const cjs = ts.resolveModuleName(
      "@frontspan/codegen/sync-read",
      join(scratch, "consumer.cts"),
      { moduleResolution: ts.ModuleResolutionKind.NodeNext },
      ts.sys,
      undefined,
      undefined,
      ts.ModuleKind.CommonJS,
    );
    expect(cjs.resolvedModule).toBeUndefined();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 15_000);
