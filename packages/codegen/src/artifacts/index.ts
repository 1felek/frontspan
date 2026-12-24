import type {
  Artifact,
  Outcome,
  ResolvedPlan,
  TextDraft,
} from "../internal/contracts.js";
import { sha256 } from "../internal/digest.mjs";
import {
  Problems,
  compare,
  validateArtifactGraph,
} from "../internal/validation.js";

/**
 * Recorded as `toolchain.formatter` in generated locks (docs/specifications/SYNC-V1.md).
 * Change it whenever finalization would produce different bytes for the same drafts.
 */
export const outputNormalizationVersion = "0.0.0";

export function finalizeArtifacts(
  plan: ResolvedPlan,
  drafts: readonly TextDraft[],
): Outcome<readonly Artifact[]> {
  const problems = new Problems();
  validateArtifactGraph(plan.artifacts, problems);
  const planned = new Set(plan.artifacts.map(({ path }) => path));
  const contents = new Map<string, string>();
  for (const { path, content } of drafts) {
    if (!planned.has(path))
      problems.report(
        "GEN_DRAFT_EXTRA",
        "A renderer produced an unplanned artifact draft.",
      );
    if (contents.has(path))
      problems.report(
        "GEN_DRAFT_DUPLICATE",
        "Multiple renderer drafts target the same artifact.",
      );
    if (!content.isWellFormed())
      problems.report(
        "GEN_DRAFT_ENCODING",
        "An artifact draft is not well-formed UTF-8 text.",
      );
    contents.set(path, content);
  }
  if ([...planned].some((path) => !contents.has(path))) {
    problems.report(
      "GEN_DRAFT_MISSING",
      "A planned artifact is missing its renderer draft.",
    );
  }
  if (problems.any) return problems.failure();

  const artifacts = [...plan.artifacts]
    .sort((a, b) => compare(a.path, b.path))
    .map((entry): Artifact => {
      const content = contents
        .get(entry.path)!
        .replace(/^\uFEFF+/u, "")
        .replace(/\r\n?/gu, "\n");
      const text = content.endsWith("\n") ? content : `${content}\n`;
      return {
        ...entry,
        owners: entry.owners.map(([kind, id]) => [kind, id]),
        dependencies: [...entry.dependencies],
        content: text,
        digest: sha256(text),
      };
    });
  return { ok: true, value: artifacts, diagnostics: [] };
}
