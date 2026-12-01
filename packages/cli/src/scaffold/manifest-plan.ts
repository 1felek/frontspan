import {
  dependencyDeclarations,
  overriddenPackages,
  parseManifest,
  record,
  validDependencySections,
} from "./manifest.js";
import { frontspanPackages, stableVersion } from "./model.js";
import type { ScaffoldPreview } from "./plan.js";

const sections = ["dependencies", "devDependencies"] as const;
type Section = (typeof sections)[number];

// The entire original document has already been parsed and checked for duplicate
// keys. Locate only the opening braces of the two direct dependency maps, so an
// insertion preserves every byte of the pre-existing declarations and scripts.
function sectionOffsets(text: string): Map<Section, number> {
  const offsets = new Map<Section, number>();
  let depth = 0;
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/gu)) {
    const token = match[0];
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (depth === 1) {
      const name: unknown = JSON.parse(token);
      const section = sections.find((value) => value === name);
      const end = match.index + token.length;
      const objectStart = /^[ \t\r\n]*:[ \t\r\n]*\{/u.exec(text.slice(end));
      if (section && objectStart)
        offsets.set(section, end + objectStart[0].length);
    }
  }
  return offsets;
}

/** Produce candidate bytes only. Approval and writing are separate operations. */
export function previewManifestAdditions(
  original: string,
  preview: ScaffoldPreview,
):
  | { readonly ok: true; readonly text: string; readonly changed: boolean }
  | { readonly ok: false; readonly reason: "manifest-conflict" } {
  const conflict = { ok: false, reason: "manifest-conflict" } as const;
  // The filesystem layer separately enforces the byte limit on input/output.
  if (
    !original.isWellFormed() ||
    original.length > 256 * 1024 ||
    preview.status !== "preview" ||
    preview.operation === "create"
  )
    return conflict;
  try {
    const current = parseManifest(original);
    if (!validDependencySections(current)) return conflict;
    const overrides = overriddenPackages(current, frontspanPackages);
    const additions = new Map<Section, Map<string, string>>();
    const seen = new Set<string>();
    for (const intent of preview.dependencies) {
      const { package: name, section, action, version } = intent;
      if (
        seen.has(name) ||
        !frontspanPackages.some((known) => known === name) ||
        !sections.includes(section) ||
        !stableVersion(version) ||
        version === null ||
        overrides.has(name)
      )
        return conflict;
      seen.add(name);
      const existing = dependencyDeclarations(current, name);
      if (action === "keep") {
        if (
          existing.length !== 1 ||
          existing[0].section !== section ||
          existing[0].value !== version
        )
          return conflict;
        continue;
      }
      if (action !== "add" || existing.length !== 0) return conflict;
      const group = additions.get(section) ?? new Map<string, string>();
      group.set(name, version);
      additions.set(section, group);
    }
    if (!additions.size) return { ok: true, text: original, changed: false };

    const offsets = sectionOffsets(original);
    const edits: { index: number; insert: string }[] = [];
    const missing: string[] = [];
    for (const section of sections) {
      const group = additions.get(section);
      if (!group) continue;
      const members = frontspanPackages.flatMap((name) => {
        const version = group.get(name);
        return version === undefined
          ? []
          : [`${JSON.stringify(name)}: ${JSON.stringify(version)}`];
      });
      const offset = offsets.get(section);
      if (offset === undefined) {
        if (Object.hasOwn(current, section)) return conflict;
        missing.push(
          `${JSON.stringify(section)}: {\n    ${members.join(",\n    ")}\n  }`,
        );
      } else {
        const count = Object.keys(record(current[section]) ?? {}).length;
        edits.push({
          index: offset,
          insert: `\n    ${members.join(",\n    ")}${count ? "," : "\n  "}`,
        });
      }
    }
    if (missing.length) {
      edits.push({
        index: original.indexOf("{") + 1,
        insert: `\n  ${missing.join(",\n  ")}${Object.keys(current).length ? "," : "\n"}`,
      });
    }
    let text = original;
    for (const { index, insert } of edits.sort((a, b) => b.index - a.index)) {
      text = text.slice(0, index) + insert + text.slice(index);
    }
    if (
      text.length > 256 * 1024 ||
      !validDependencySections(parseManifest(text))
    )
      return conflict;
    return { ok: true, text, changed: true };
  } catch {
    return conflict;
  }
}
