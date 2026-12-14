import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

const workspace = new URL("../../../", import.meta.url);
const scratch = new URL("../.cache/", import.meta.url);
const artifacts = () => {
  try {
    return readdirSync(scratch)
      .filter((name) => name.startsWith("ui-native-"))
      .sort();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return [];
  }
};

function expectFailure(expected, args = [], env = process.env) {
  const before = artifacts();
  const run = spawnSync(
    process.execPath,
    [
      "--permission",
      "--allow-addons",
      "--allow-fs-read=*",
      "--allow-fs-write=packages/studio/.cache",
      "packages/studio/scripts/build-ui.mjs",
      ...args,
    ],
    { cwd: workspace, env, encoding: "utf8", timeout: 30_000 },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  for (const pattern of expected) assert.match(run.stderr, pattern);
  assert.doesNotMatch(run.stdout, /Studio stub UI:/);
  assert.deepEqual(artifacts(), before);
}

for (const name of ["rolldown", "oxide", "lightningcss"]) {
  test(
    "the workspace UI build refuses a failed " + name + " native load",
    () => {
      const expected = [new RegExp("Simulated native load failure: " + name)];
      if (name !== "lightningcss") expected.push(/Denied WASI\/WASM module:/);
      expectFailure(expected, ["--deny-native=" + name]);
    },
  );
}

for (const [key, value] of [
  ["NAPI_RS_FORCE_WASI", "true"],
  ["NAPI_RS_WASI_FLAVOR", "wasm32-wasi"],
  ["NAPI_RS_NATIVE_LIBRARY_PATH", "override.node"],
]) {
  test("the workspace UI build rejects " + key, () => {
    expectFailure([/refuses runtime or native binding overrides/], [], {
      ...process.env,
      [key]: value,
    });
  });
}
