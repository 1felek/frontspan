import { copyFileSync, cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect } from "vitest";

const require = createRequire(import.meta.url);

export function stageZod(temp) {
  const manifestPath = require.resolve("zod/package.json");
  const manifest = require(manifestPath);
  expect(manifest.name).toBe("zod");
  expect(manifest.version).toBe("4.6.7");
  expect(manifest.license).toBe("MIT");
  for (const key of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ])
    expect(manifest[key] ?? {}).toEqual({});

  const { types, import: esm, require: cjs } = manifest.exports["./v4"];
  expect({ types, esm, cjs }).toEqual({
    types: "./v4/index.d.cts",
    esm: "./v4/index.js",
    cjs: "./v4/index.cjs",
  });
  const source = dirname(manifestPath);
  const installed = join(temp, "node_modules", "zod");
  mkdirSync(installed, { recursive: true });
  // Keep the published targets and their real files, but expose no alternate Zod entry points.
  writeFileSync(
    join(installed, "package.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      type: manifest.type,
      exports: { "./v4": { types, import: esm, require: cjs } },
    }),
    { flag: "wx" },
  );
  cpSync(join(source, "v4"), join(installed, "v4"), { recursive: true });
  copyFileSync(join(source, "LICENSE"), join(installed, "LICENSE"));
}
