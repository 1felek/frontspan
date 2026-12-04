// Renders planned barrel artifacts. A barrel re-exports every symbol of its
// planned non-barrel dependencies by name and exposes each planned namespace as
// `export * as name`, pointing at exactly one domain barrel dependency.
import type { TextDraft } from "../internal/contracts.js";
import type { Report } from "../types/diagnostics.js";
import { sameOwner, type PlanIndex } from "../types/plan-index.js";
import {
  compare,
  generatedHeader,
  moduleSpecifier,
  namedClause,
  stringLiteral,
} from "../types/syntax.js";

export function renderBarrelArtifacts(
  index: PlanIndex,
  report: Report,
): TextDraft[] {
  const drafts: TextDraft[] = [];
  const paths = [...index.artifacts.values()]
    .filter((artifact) => artifact.kind === "barrel")
    .map((artifact) => artifact.path)
    .sort(compare);

  for (const path of paths) {
    const artifact = index.artifacts.get(path)!;
    const exported = new Set<string>();
    const conflict = (name: string) => {
      if (!exported.has(name)) {
        exported.add(name);
        return false;
      }
      report({
        code: "GEN_PLAN_NAME_CONFLICT",
        message: "A barrel would export the same name twice.",
      });
      return true;
    };

    const namespaces: string[] = [];
    const targeted = new Set<string>();
    for (const symbol of index.symbolsByPath.get(path) ?? []) {
      const targets = artifact.dependencies.filter((dependency) => {
        const target = index.artifacts.get(dependency)!;
        return (
          target.kind === "barrel" &&
          target.owners.some((owner) => sameOwner(owner, symbol.owner))
        );
      });
      if (targets.length !== 1) {
        report({
          code: "GEN_PLAN_DEPENDENCY_MISSING",
          message:
            "A planned namespace does not identify exactly one domain barrel dependency.",
        });
        continue;
      }
      const target = targets[0]!;
      if (targeted.has(target))
        report({
          code: "GEN_PLAN_INVALID",
          message: "Two planned namespaces re-export the same barrel.",
        });
      targeted.add(target);
      if (conflict(symbol.exportName)) continue;
      namespaces.push(
        `export * as ${symbol.exportName} from ${stringLiteral(moduleSpecifier(path, target))};\n`,
      );
    }

    const reexports: [string, string][] = [];
    for (const dependency of artifact.dependencies) {
      const target = index.artifacts.get(dependency)!;
      if (target.kind === "barrel") {
        if (!targeted.has(dependency))
          report({
            code: "GEN_PLAN_BARREL_IMPORT",
            message:
              "A barrel dependency must be re-exported under a planned namespace.",
          });
        continue;
      }
      const names = (index.symbolsByPath.get(dependency) ?? [])
        .filter(({ role }) => role !== "query-scope-internal")
        .map((symbol) => symbol.exportName)
        .filter((name) => !conflict(name));
      if (names.length === 0) continue;
      const specifier = moduleSpecifier(path, dependency);
      reexports.push([
        specifier,
        namedClause(
          target.kind === "types" ? "export type" : "export",
          names,
          specifier,
        ),
      ]);
    }

    const body = [
      ...reexports.sort(([a], [b]) => compare(a, b)).map(([, text]) => text),
      ...namespaces.sort(compare),
    ];
    if (body.length === 0) {
      report({
        code: "GEN_PLAN_EMPTY_ARTIFACT",
        message: "A planned barrel exports nothing.",
      });
      continue;
    }
    drafts.push({ path, content: `${generatedHeader}\n${body.join("")}` });
  }
  return drafts;
}
