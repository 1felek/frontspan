import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { execPath } from "node:process";
import { fileURLToPath, URL } from "node:url";
import { expect, test } from "vitest";

const require = createRequire(import.meta.url);

test("public config entrypoints preserve the runtime resource type and expose a sound loader union", () => {
  const result = spawnSync(
    execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "--ignoreConfig",
      "--noEmit",
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2024",
      "--allowJs",
      "--resolveJsonModule",
      fileURLToPath(new URL("./config-types.consumer.ts", import.meta.url)),
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 12000);
