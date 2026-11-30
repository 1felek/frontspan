export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseManifest(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  const object = record(value);
  if (!object) throw new Error("Manifest must be an object");

  // JSON.parse has checked the grammar. Scan string tokens separately because
  // JSON.parse alone silently chooses the last duplicate member (including an
  // escaped spelling of the same key).
  const containers: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case "{":
      case "[":
        if (containers.length === 64)
          throw new Error("Manifest is too deeply nested");
        containers.push(text[i] === "{" ? new Set() : null);
        break;
      case "}":
      case "]":
        containers.pop();
        break;
      case '"': {
        const start = i++;
        while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
        let next = i + 1;
        while (" \r\n\t".includes(text[next] ?? "!")) next++;
        if (text[next] !== ":") break;
        const keys = containers.at(-1);
        const key = JSON.parse(text.slice(start, i + 1)) as string;
        if (
          !keys ||
          keys.has(key) ||
          key === "__proto__" ||
          key === "constructor" ||
          key === "prototype"
        ) {
          throw new Error("Ambiguous manifest member");
        }
        keys.add(key);
        break;
      }
    }
  }
  return object;
}

export const dependencySections = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

export function dependencyDeclarations(
  manifest: Record<string, unknown>,
  name: string,
) {
  return dependencySections.flatMap((section) => {
    const map = record(manifest[section]);
    const value = map && Object.hasOwn(map, name) ? map[name] : undefined;
    return value === undefined ? [] : [{ section, value }];
  });
}

export function overriddenPackages(
  manifest: Record<string, unknown>,
  known: readonly string[],
): ReadonlySet<string> {
  const affected = new Set<string>();
  function visit(value: unknown): void {
    if (value === undefined) return;
    const map = record(value);
    if (!map) throw new Error("Invalid manifest overrides");
    for (const [selector, override] of Object.entries(map)) {
      // npm can nest selectors; legacy pnpm selectors can use parent>child.
      for (const part of selector.split(">")) {
        const key = part.trim();
        for (const name of known) {
          if (key === name || key.startsWith(`${name}@`)) affected.add(name);
        }
      }
      if (typeof override !== "string") visit(override);
    }
  }
  const pnpm = record(manifest.pnpm);
  if (Object.hasOwn(manifest, "pnpm") && !pnpm)
    throw new Error("Invalid pnpm manifest settings");
  visit(manifest.overrides);
  visit(pnpm?.overrides);
  return affected;
}

export function validDependencySections(
  manifest: Record<string, unknown>,
): boolean {
  return dependencySections.every((section) => {
    if (!Object.hasOwn(manifest, section)) return true;
    const map = record(manifest[section]);
    return (
      map !== null &&
      Object.values(map).every(
        (value) => typeof value === "string" && value.trim() !== "",
      )
    );
  });
}
