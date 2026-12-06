import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import ts from "typescript";

const { root, resource, inputs, planDigest, cut } = JSON.parse(process.argv[2]);
let receipt;
async function stopAtCut() {
  const wait = once(process, "disconnect");
  process.send({ cut, receipt });
  await wait;
}

// Observe real Core writes in this child only. The parent kills the process
// at the IPC barrier; no cooperating recovery or shipped fault hook runs.
if (cut === "after-delete") {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (to.endsWith(".deleted")) await stopAtCut();
  };
} else {
  assert.equal(cut, "committed-cleanup");
  const unlink = fs.unlink;
  fs.unlink = async (file) => {
    if (file.endsWith(".undo") || file.endsWith(".deleted")) await stopAtCut();
    await unlink(file);
  };
}
syncBuiltinESMExports();

// Run the current Codegen source with NodeNext specifiers in a fresh process.
// Core resolves through its built Node-only package exports.
const source = new URL("../../src/", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(source) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    ) {
      const candidate = new URL(
        specifier.slice(0, -3) + ".ts",
        context.parentURL,
      );
      if (existsSync(candidate)) return next(candidate.href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(source) || !url.endsWith(".ts"))
      return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2024,
        },
      }).outputText,
    };
  },
});
const { prepareReviewedSync, applyReviewedSync } =
  await import("../../src/sync/live-transaction.ts");

async function readSide({ lock, snapshot, settings }) {
  return {
    lockBytes: await fs.readFile(join(root, lock)),
    snapshots: new Map([[resource, await fs.readFile(join(root, snapshot))]]),
    settings,
  };
}
const prepared = await prepareReviewedSync(
  root,
  { evidence: [] },
  planDigest,
  async () => ({
    baseline: await readSide(inputs.baseline),
    next: await readSide(inputs.next),
  }),
);
assert.equal(prepared.ok, true, JSON.stringify(prepared));
receipt = prepared.receipt;
assert.fail(
  "Apply returned without interruption: " +
    JSON.stringify(await applyReviewedSync(root, receipt)),
);
