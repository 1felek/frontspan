import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { finalizeArtifacts } from "../../src/artifacts/index.js";
import { planGeneration } from "../../src/plan/index.js";
import { emitTypeArtifacts } from "../../src/types/index.js";
import { minimalInput } from "../fixtures/minimal.js";
import { recursiveCases, recursiveInput } from "../fixtures/recursive.js";
import { runConsumer } from "./run-consumer.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const sorted = (values, key) =>
  [...values].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
const byPath = ({ path }) => path;
const symbolKey = ({ path, exportName }) => `${path}\0${exportName}`;

function generate(input) {
  const plan = planGeneration(input);
  if (!plan.ok) return { plan, result: plan };
  const drafts = emitTypeArtifacts(input, plan.value);
  if (!drafts.ok) return { plan, result: drafts };
  return { plan, result: finalizeArtifacts(plan.value, drafts.value) };
}

function inspectImports(artifact, omittedSymbols) {
  const source = ts.createSourceFile(
    artifact.path,
    artifact.content,
    ts.ScriptTarget.ES2024,
    true,
  );
  const modules = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      expect(clause?.isTypeOnly).toBe(true);
      expect(ts.isNamedImports(clause.namedBindings)).toBe(true);
      modules.push({
        kind: "type-import",
        from: statement.moduleSpecifier.text,
        names: clause.namedBindings.elements
          .map(({ name }) => name.text)
          .sort(),
      });
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      const clause = statement.exportClause;
      const namespace = ts.isNamespaceExport(clause);
      expect(namespace || statement.isTypeOnly).toBe(true);
      modules.push({
        kind: namespace ? "namespace-export" : "type-export",
        from: statement.moduleSpecifier.text,
        names: namespace
          ? [clause.name.text]
          : clause.elements.map(({ name }) => name.text).sort(),
      });
    }
  }
  function visit(node) {
    expect(node.kind).not.toBe(ts.SyntaxKind.AnyKeyword);
    if (ts.isIdentifier(node)) expect(omittedSymbols).not.toContain(node.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return sorted(modules, JSON.stringify);
}

function checkOracle(name, plan, artifacts) {
  const expected = JSON.parse(read(`../expectations/${name}.json`));
  expect(plan.artifacts).toEqual(sorted(expected.artifacts, byPath));
  expect(plan.symbols).toEqual(sorted(expected.symbols, symbolKey));
  expect(artifacts.map(byPath)).toEqual(plan.artifacts.map(byPath));
  for (const artifact of artifacts) {
    expect(inspectImports(artifact, expected.omittedSymbols ?? [])).toEqual(
      sorted(expected.modules[artifact.path], JSON.stringify),
    );
    const digest = createHash("sha256")
      .update(artifact.content, "utf8")
      .digest("hex");
    expect(artifact.digest).toBe(`sha256:${digest}`);
  }
}

describe("selected-IR to generated TypeScript consumer", () => {
  it.each([
    { name: "minimal", input: minimalInput },
    { name: "recursive", input: recursiveInput },
  ])(
    "compiles and runs the independent $name consumer",
    ({ name, input }) => {
      const first = generate(input);
      expect(first.plan.ok, JSON.stringify(first.plan.diagnostics)).toBe(true);
      expect(first.result.ok, JSON.stringify(first.result.diagnostics)).toBe(
        true,
      );
      checkOracle(name, first.plan.value, first.result.value);
      expect(generate(input)).toEqual(first);
      if (name === "recursive")
        expect(generate(recursiveCases.reordered())).toEqual(first);
      const positive = {
        path: "consumer.ts",
        content: read(`../fixtures/${name}.consumer.ts.txt`),
      };
      expect(runConsumer(first.result, { positive })).toEqual({ staged: true });
    },
    30_000,
  );

  it.each([
    ["collision", recursiveCases.symbolCollision, "GEN_SYMBOL_COLLISION"],
    ["name", recursiveCases.invalidName, "GEN_ENDPOINT_NAME"],
    ["reserved domain", recursiveCases.reservedDomain, "GEN_DOMAIN_NAME"],
    [
      "unsupported selected schema",
      recursiveCases.unsupportedSelected,
      "GEN_UNSUPPORTED_SCHEMA",
    ],
  ])(
    "does not stage output after a terminal %s diagnostic",
    (_name, makeInput, code) => {
      const failed = generate(makeInput()).result;
      expect(failed.ok).toBe(false);
      expect(failed).not.toHaveProperty("value");
      expect(failed.diagnostics).toEqual([
        expect.objectContaining({ code, phase: "generate", severity: "error" }),
      ]);
      expect(runConsumer(failed)).toEqual({ staged: false });
    },
  );
});
