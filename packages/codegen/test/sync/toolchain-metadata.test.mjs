import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { outputNormalizationVersion } from "../../src/artifacts/index.js";

const repository = new URL("../../../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, repository), "utf8");
const manifest = (name) => JSON.parse(read(`packages/${name}/package.json`));

// The carriers only resolve their imports once packed, so inspect their source here.
// The installed pipeline and pilot probe compare the values that they actually record.
it.each([
  "scripts/first-generation-local/generate.mjs",
  "scripts/first-generation-pilot/recapture.mjs",
])("records the shipped toolchain in %s", (path) => {
  const source = read(path);
  const blocks = [
    ...source.matchAll(/const toolchain = Object\.freeze\(\{\n(.*?)\n\}\);/gsu),
  ];
  expect(blocks).toHaveLength(1);
  const fields = blocks[0][1]
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"));
  expect(fields).toEqual([
    `  frontspan: "${manifest("cli").version}",`,
    `  parser: "${manifest("openapi").dependencies.jsonschema}",`,
    `  emitter: "${manifest("codegen").version}",`,
    "  formatter: outputNormalizationVersion,",
  ]);
  expect(source).toContain(
    'import { outputNormalizationVersion } from "./codegen/artifacts/index.js";',
  );
});

it("does not ship an external formatter", () => {
  expect(outputNormalizationVersion).toBe("0.0.0");
  for (const name of ["cli", "codegen", "core", "openapi"])
    expect(manifest(name).dependencies ?? {}).not.toHaveProperty("prettier");
});
