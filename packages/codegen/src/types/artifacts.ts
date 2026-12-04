// Renders planned `types` artifacts: one type alias per planned model, input
// and data symbol, with direct type-only imports between types artifacts.
import type { TextDraft } from "../internal/contracts.js";
import { printType, type TypeExpr } from "./ast.js";
import type { Report } from "./diagnostics.js";
import { EndpointTypes } from "./endpoint.js";
import type { PlanIndex } from "./plan-index.js";
import { newUsage, SchemaTypes } from "./schema.js";
import {
  compare,
  generatedHeader,
  moduleSpecifier,
  namedClause,
  printDoc,
} from "./syntax.js";

/**
 * Models whose aliases refer to each other only through unions,
 * intersections or plain aliases are rejected: TypeScript cannot declare them.
 */
function checkRecursion(
  unguarded: ReadonlyMap<string, ReadonlySet<string>>,
  report: Report,
): void {
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const [model, targets] of unguarded) {
    remaining.set(model, targets.size);
    for (const target of targets) {
      const list = dependents.get(target) ?? [];
      list.push(model);
      dependents.set(target, list);
    }
  }
  const ready = [...remaining].filter(([, n]) => n === 0).map(([m]) => m);
  for (let model = ready.pop(); model !== undefined; model = ready.pop()) {
    for (const dependent of dependents.get(model) ?? []) {
      const left = remaining.get(dependent)! - 1;
      remaining.set(dependent, left);
      if (left === 0) ready.push(dependent);
    }
  }
  for (const [schemaId, left] of remaining) {
    if (left > 0)
      report({
        code: "GEN_RECURSION_UNSUPPORTED",
        message:
          "A recursive model refers to itself only through unions, intersections or aliases.",
        schemaId,
      });
  }
}

export function renderTypesArtifacts(
  index: PlanIndex,
  report: Report,
): TextDraft[] {
  const schemas = new SchemaTypes(index, report);
  const endpoints = new EndpointTypes(schemas, report);
  const unguarded = new Map<string, ReadonlySet<string>>();
  const drafts: TextDraft[] = [];
  const paths = [...index.artifacts.values()]
    .filter((artifact) => artifact.kind === "types")
    .map((artifact) => artifact.path)
    .sort(compare);

  for (const path of paths) {
    const artifact = index.artifacts.get(path)!;
    const symbols = index.symbolsByPath.get(path) ?? [];
    if (symbols.length === 0) {
      report({
        code: "GEN_PLAN_EMPTY_ARTIFACT",
        message: "A planned types artifact defines no symbols.",
      });
      continue;
    }
    if (
      artifact.dependencies.some(
        (dependency) => index.artifacts.get(dependency)?.kind !== "types",
      )
    )
      report({
        code: "GEN_PLAN_BARREL_IMPORT",
        message: "A types artifact may depend only on other types artifacts.",
      });

    const references = new Set<string>();
    const declarations: string[] = [];
    for (const symbol of symbols) {
      const [, ownerId] = symbol.owner;
      const usage = newUsage();
      let type: TypeExpr;
      let doc: string[] = [];
      if (symbol.role === "model") {
        type = schemas.declaration(ownerId, usage);
        doc = schemas.doc(ownerId);
        unguarded.set(ownerId, usage.unguarded);
      } else {
        const endpoint = index.ir.endpoints[ownerId]!;
        type =
          symbol.role === "input"
            ? endpoints.input(endpoint, usage)
            : endpoints.data(endpoint, usage);
      }
      for (const reference of usage.references) references.add(reference);
      declarations.push(
        `${printDoc(doc, "")}export type ${symbol.exportName} = ${printType(type, "")};\n`,
      );
    }

    const local = new Set(symbols.map((symbol) => symbol.exportName));
    const importedNames = new Map<string, string>();
    const imports = new Map<string, string[]>();
    for (const schemaId of [...references].sort(compare)) {
      const target = index.models.get(schemaId)!;
      if (target.path === path) continue;
      if (!artifact.dependencies.includes(target.path)) {
        report({
          code: "GEN_PLAN_DEPENDENCY_MISSING",
          message:
            "A referenced model is defined in an artifact that is not a planned dependency.",
          schemaId,
        });
        continue;
      }
      const previous = importedNames.get(target.exportName);
      if (local.has(target.exportName) || (previous ?? schemaId) !== schemaId) {
        report({
          code: "GEN_PLAN_NAME_CONFLICT",
          message:
            "An imported model name conflicts with another name in the importing artifact.",
          schemaId,
        });
        continue;
      }
      importedNames.set(target.exportName, schemaId);
      const specifier = moduleSpecifier(path, target.path);
      imports.set(specifier, [
        ...(imports.get(specifier) ?? []),
        target.exportName,
      ]);
    }
    const importText = [...imports]
      .sort(([a], [b]) => compare(a, b))
      .map(([specifier, names]) =>
        namedClause("import type", names.sort(compare), specifier),
      )
      .join("");
    drafts.push({
      path,
      content: `${generatedHeader}\n${importText === "" ? "" : `${importText}\n`}${declarations.join("\n")}`,
    });
  }
  checkRecursion(unguarded, report);
  return drafts;
}
