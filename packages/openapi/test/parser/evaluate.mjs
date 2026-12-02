// Offline evaluation supervisor. No candidate code is loaded in this process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import console from "node:console";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { readFixture } from "./admission.mjs";

const pins = {
  "@scalar/openapi-validator": "0.1.29",
  "js-yaml": "5.5.0",
  "@scalar/openapi-parser": "0.29.31",
  "@apidevtools/swagger-parser": "13.1.0",
};
const [, , installArg, fixturesArg, extra] = process.argv;
assert(
  installArg && fixturesArg && !extra,
  "usage: node evaluate.mjs INSTALL CONTRACT_FIXTURES",
);
assert.equal(
  process.platform,
  "darwin",
  "this harness requires macOS sandbox-exec; no unsandboxed fallback",
);
const install = realpathSync(installArg);
const fixtures = realpathSync(fixturesArg);
// Resolve the approved package export before handing its installed path to the read-only child.
const core = realpathSync(
  fileURLToPath(import.meta.resolve("@frontspan/core/strict-json")),
);
const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const lockBytes = readFileSync(join(install, "package-lock.json"));
assert(
  lockBytes.equals(
    readFileSync(new URL("./comparator-lock.json", import.meta.url)),
  ),
  "isolated install must use the archived comparator lockfile",
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const corpusInventory = readFileSync(
  new URL("./corpus.sha256", import.meta.url),
  "utf8",
);
for (const line of corpusInventory.trim().split("\n")) {
  const match =
    /^([a-f0-9]{64}) {2}((?:catalog-order|edge-cases)\/[a-zA-Z0-9.-]+)$/u.exec(
      line,
    );
  assert(match, "invalid checked-in corpus digest entry");
  const [, expected, name] = match;
  assert.equal(sha256(readFixture(join(fixtures, name))), expected, name);
}
const lock = JSON.parse(lockBytes);
assert.deepEqual(lock.packages[""].dependencies, pins);
const installed = Object.entries(lock.packages)
  .filter(([path]) => path !== "")
  .map(([path, record]) => {
    const manifest = JSON.parse(
      readFileSync(join(install, path, "package.json"), "utf8"),
    );
    assert.equal(manifest.version, record.version, path);
    assert.equal(manifest.license, record.license, path);
    assert.match(record.integrity, /^sha512-/u, path);
    return {
      path,
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      integrity: record.integrity,
      dependencies: manifest.dependencies ?? {},
      peers: manifest.peerDependencies ?? {},
    };
  });
const timeoutMs = 15_000;
const maxOldSpaceMiB = 128;
const maxBuffer = 1024 * 1024;
const profile =
  "(version 1) (allow default) (deny network*) (deny file-write*)";
const permissions = [dirname(worker), join(install, "node_modules"), fixtures];
// The resolver for package exports uses the isolated manifest as its parent.
permissions.push(join(install, "package.json"));
permissions.push(dirname(core));

function run() {
  const child = spawnSync(
    "/usr/bin/sandbox-exec",
    [
      "-p",
      profile,
      process.execPath,
      `--max-old-space-size=${maxOldSpaceMiB}`,
      "--permission",
      ...permissions.map((path) => `--allow-fs-read=${path}`),
      worker,
      install,
      fixtures,
      core,
    ],
    {
      cwd: install,
      env: {
        PATH: "/usr/bin:/bin",
        LANG: "C",
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer,
    },
  );
  if (child.error) throw child.error;
  assert.equal(
    child.status,
    0,
    `sandboxed worker failed (${child.signal ?? child.status}): ${child.stderr}`,
  );
  assert.equal(child.stderr, "", "unexpected worker stderr");
  return JSON.parse(child.stdout);
}

const first = run();
const second = run();
assert.equal(
  JSON.stringify(first),
  JSON.stringify(second),
  "fresh-process results/diagnostics differ",
);
console.log(
  JSON.stringify(
    {
      node: process.version,
      runs: 2,
      freshProcessRepeatEqual: true,
      supervision: {
        timeoutMs,
        maxOldSpaceMiB,
        maxBuffer,
        profile,
        nodePermissions: true,
      },
      coreModule: { sha256: sha256(readFileSync(core)) },
      inventory: { lockSha256: sha256(lockBytes), packages: installed },
      ...first,
    },
    null,
    2,
  ),
);
