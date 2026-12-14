import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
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

const launcher = "packages/studio/scripts/build-ui.sh";

function expectFailure(expected, args = [], override) {
  const before = artifacts();
  // Never inherit NODE_OPTIONS, DYLD, BASH_ENV, or any other ambient value.
  // Inject one controlled value inside a clean shell for each refusal probe.
  const command = override
    ? [
        "-p",
        "-c",
        'export "$1=$2"; source "$3" "$4"',
        "studio-probe",
        ...override,
        launcher,
        process.versions.node,
      ]
    : ["-p", launcher, process.versions.node, ...args];
  const run = spawnSync("/bin/bash", command, {
    cwd: workspace,
    env: { HOME: homedir() },
    encoding: "utf8",
    timeout: 30_000,
  });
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

for (const override of [
  ["NAPI_RS_FORCE_WASI", "true"],
  ["NAPI_RS_WASI_FLAVOR", "wasm32-wasi"],
  ["NAPI_RS_NATIVE_LIBRARY_PATH", "override.node"],
  ["NODE_OPTIONS", "--trace-warnings"],
  ["NODE_PATH", "override-path"],
  ["DYLD_LIBRARY_PATH", "override-path"],
]) {
  test("the launcher rejects " + override[0] + " before starting Node", () => {
    expectFailure(
      [/refuses runtime or native binding overrides before starting Node/],
      [],
      override,
    );
  });
}

test("the demo has no package-root HTML entry and the stock Vite config refuses", async () => {
  assert.equal(existsSync(new URL("../index.html", import.meta.url)), false);
  await assert.rejects(
    import("../browser/vite.config.mjs"),
    /guarded Studio UI build/,
  );
});
