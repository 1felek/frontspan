import type { Diagnostic } from "@frontspan/core";
import type { Outcome, PlannedArtifact } from "./contracts.js";
import { utf8Length } from "./digest.mjs";

export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const sortedSet = (values: Iterable<string>) =>
  [...new Set(values)].sort(compare);
export const fold = (path: string) => path.normalize("NFC").toLowerCase();

export class Problems {
  private readonly issues = new Map<string, Diagnostic>();

  report(code: string, message: string) {
    this.issues.set(code, {
      code,
      message,
      phase: "generate",
      severity: "error",
    });
  }

  get any() {
    return this.issues.size !== 0;
  }

  failure(): Outcome<never> {
    return {
      ok: false,
      diagnostics: [...this.issues.values()].sort((a, b) =>
        compare(a.code, b.code),
      ),
    };
  }
}

export function portablePath(path: string): boolean {
  return (
    utf8Length(path) <= 1024 &&
    path.isWellFormed() &&
    path
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          utf8Length(part) <= 255 &&
          !Array.from(part).some(
            (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127,
          ) &&
          !/[\\:<>"|?*]/u.test(part) &&
          !part.startsWith(".") &&
          !/[. ]$/u.test(part) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(
            part,
          ) &&
          fold(part) !== "node_modules",
      )
  );
}

const protectedPaths = [
  "frontspan.config.json",
  "frontspan/frontspan.lock.json",
  "frontspan/contracts",
  "frontspan/endpoints",
  "frontspan/environments",
  "frontspan/modules",
  "frontspan/resources",
];

export function safeGeneratedPath(path: string): boolean {
  if (!portablePath(path)) return false;
  const folded = fold(path);
  return !protectedPaths.some(
    (reserved) =>
      folded === reserved ||
      folded.startsWith(`${reserved}/`) ||
      reserved.startsWith(`${folded}/`),
  );
}

export function validateArtifactGraph(
  artifacts: readonly PlannedArtifact[],
  problems: Problems,
) {
  const paths = new Set<string>();
  const folded = new Set<string>();
  for (const { path } of artifacts) {
    if (!safeGeneratedPath(path)) {
      problems.report(
        "GEN_INVALID_PATH",
        "An artifact path is unsafe or overlaps a protected project path.",
      );
    }
    if (paths.has(path)) {
      problems.report(
        "GEN_DUPLICATE_PRODUCER",
        "Multiple producers claimed the same artifact.",
      );
    } else if (folded.has(fold(path))) {
      problems.report(
        "GEN_PATH_COLLISION",
        "Artifact paths collide under portable case folding; use distinct domain slugs.",
      );
    }
    paths.add(path);
    folded.add(fold(path));
  }
  for (const path of folded) {
    for (
      let slash = path.indexOf("/");
      slash !== -1;
      slash = path.indexOf("/", slash + 1)
    ) {
      if (!folded.has(path.slice(0, slash))) continue;
      problems.report(
        "GEN_PATH_PREFIX_COLLISION",
        "An artifact path would also be required as a directory.",
      );
      break;
    }
  }
  for (const { path, dependencies } of artifacts) {
    if (dependencies.some((target) => target === path || !paths.has(target))) {
      problems.report(
        "GEN_ARTIFACT_DEPENDENCY",
        "An artifact dependency has no distinct planned target.",
      );
    }
  }
}
