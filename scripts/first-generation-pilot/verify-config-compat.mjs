// Read-only compatibility checks using a stock build of the exact archived Core.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  loadConfig,
  loadEffectiveConfig,
} from "../../packages/core/dist/load-config.js";

const [archivedModule, legacyRoot, typesOnlyRoot] = process.argv.slice(2);
assert(archivedModule && legacyRoot && typesOnlyRoot);
const archive = await import(pathToFileURL(resolve(archivedModule)).href);
const contract = "frontspan/contracts/widgets.swagger.json";
assert.deepEqual(
  await readFile(join(typesOnlyRoot, contract)),
  await readFile(join(legacyRoot, contract)),
);
const legacy = await archive.loadConfig(legacyRoot);
assert(legacy.ok);
assert.equal(legacy.config.endpoints[0].value.execution.mode, "direct");
assert.deepEqual(await loadConfig(legacyRoot), legacy);
const checked = await loadEffectiveConfig(typesOnlyRoot, { evidence: [] });
assert(checked.ok);
assert.equal(checked.config.endpoints[0].executionMode, "types-only");
assert.deepEqual(checked.config.resources, [{ id: "widgets", provenance: {} }]);

async function rejects(root, document, pointer, message) {
  const result = await archive.loadConfig(root);
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 1);
  const diagnostic = result.diagnostics[0];
  assert.deepEqual(
    [
      diagnostic.code,
      diagnostic.document,
      diagnostic.pointer,
      diagnostic.message,
    ],
    ["CFG_SCHEMA_INVALID", document, pointer, message],
  );
}

await rejects(
  typesOnlyRoot,
  "resource",
  "/upstream",
  "Required property is missing.",
);
// Hold the old-compatible resource constant to reach the archived endpoint check.
const temp = await mkdtemp(join(tmpdir(), "frontspan-old-reader-"));
try {
  const root = join(temp, "legacy");
  await cp(legacyRoot, root, { recursive: true });
  const path = join(root, "frontspan/endpoints/widgets/read.json");
  const endpoint = JSON.parse(await readFile(path, "utf8"));
  endpoint.execution = { mode: "types-only" };
  await writeFile(path, JSON.stringify(endpoint));
  await rejects(
    root,
    "endpoint",
    "/execution/mode",
    "Unsupported discriminator.",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
