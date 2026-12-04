import { expect, test } from "vitest";
import { planSchemaGeneration } from "../../src/plan/schemas.js";
import { generateSchemas } from "../../src/schemas/generate.js";
import { recursiveCases } from "../fixtures/recursive.js";

test("allocates validators from the authoritative recursive model placement before rendering", () => {
  const input = recursiveCases.reordered();
  const output = planSchemaGeneration(input);
  expect(output.ok).toBe(true);
  if (!output.ok) return;
  const { plan, bindings } = output.value;
  const root = input.generatedRoot;
  const shared = `${root}/shared/schemas.ts`;
  expect(
    bindings
      .filter(({ path }) => path === shared)
      .map(({ exportName }) => exportName),
  ).toEqual(["BranchSchema", "TreeNodeSchema"]);
  expect(
    plan.artifacts.find(({ path }) => path === `${root}/library/index.ts`)
      ?.dependencies,
  ).toEqual([`${root}/library/schemas.ts`, `${root}/library/types.ts`]);
  const generated = generateSchemas(input);
  expect(generated.ok).toBe(true);
  expect(generateSchemas(input)).toEqual(generated);
  expect(JSON.stringify(generated)).not.toMatch(
    /AuditRecord|UpstreamEnvelope/u,
  );
});

test("omits a bodyless result validator without omitting the required input validator", () => {
  const input = recursiveCases.reordered();
  const endpoint = input.ir.endpoints["library.save"];
  endpoint.responseKind = "empty";
  endpoint.success = [{ status: "204", media: [], headers: {} }];
  const output = generateSchemas(input);
  expect(output.ok).toBe(true);
  if (!output.ok) return;
  const schema = output.value.find(({ path }) =>
    path.endsWith("/library/schemas.ts"),
  );
  expect(schema?.content).toContain("export const SaveTreeInputSchema");
  expect(schema?.content).not.toContain("SaveTreeDataSchema");
});

test("an unsupported selected runtime constraint makes finalization terminal", () => {
  const input = recursiveCases.reordered();
  const tree = Object.values(input.ir.schemas).find(
    ({ origin }) => origin.pointer === "/definitions/TreeNode",
  )!;
  tree.constraints = { minProperties: 2 };
  const generated = generateSchemas(input);
  expect(generated).toMatchObject({
    ok: false,
    diagnostics: [
      expect.objectContaining({
        code: "GEN_ZOD_UNSUPPORTED_SCHEMA",
        phase: "generate",
      }),
    ],
  });
  expect(generated).not.toHaveProperty("value");
});
