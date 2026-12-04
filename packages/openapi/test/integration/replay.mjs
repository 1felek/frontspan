import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { log } from "node:console";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const require = createRequire(import.meta.url);
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const manifest = require.resolve("vitest/package.json");
const vitest = resolve(dirname(manifest), require(manifest).bin.vitest);

function replay() {
  const child = spawnSync(
    process.execPath,
    [
      vitest,
      "run",
      "--no-cache",
      "--reporter=verbose",
      "test/integration/offline.test.mjs",
      "-t",
      "replays equivalent Swagger",
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 20_000,
      killSignal: "SIGKILL",
      maxBuffer: 1024 ** 2,
      env: {
        ...process.env,
        NODE_DISABLE_COMPILE_CACHE: "1",
        NO_COLOR: "1",
        FRONTSPAN_PRINT_S2_REPLAY: "1",
      },
    },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const digests = [
    ...child.stdout.matchAll(/^FRONTSPAN_S2_REPLAY (sha256:[0-9a-f]{64})$/gmu),
  ];
  assert.equal(
    digests.length,
    1,
    "Positive macOS production replay did not complete.",
  );
  return digests[0][1];
}

const first = replay();
assert.equal(replay(), first);
log(
  `${process.version}: independent Swagger integration processes matched ${first}`,
);
