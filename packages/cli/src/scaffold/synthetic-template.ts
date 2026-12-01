import { frontspanPackages, stableVersion } from "./model.js";
import { configPath, templateFiles, type TemplateFile } from "./paths.js";
import type { ScaffoldPreview } from "./plan.js";

const layout = `import type { ReactNode } from "react";

export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`;
const page = `export default function Page() {
  return <main>Synthetic Frontspan scaffold</main>;
}
`;
const staticFiles: Record<Exclude<TemplateFile, "package.json">, string> = {
  ".gitignore": "node_modules/\n.next/\nnext-env.d.ts\n",
  "README.md":
    "# Synthetic Frontspan scaffold\n\nOffline foundation fixture only. Package availability is not asserted.\n",
  "tsconfig.json":
    '{"compilerOptions":{"strict":true,"jsx":"preserve","noEmit":true}}\n',
  "next.config.ts": "export default {};\n",
  "app/layout.tsx": layout,
  "app/page.tsx": page,
  "src/app/layout.tsx": layout,
  "src/app/page.tsx": page,
};

const json = (data: unknown) => `${JSON.stringify(data, null, 2)}\n`;
const validSlug = (name: string) =>
  /^[a-z][a-z0-9-]{0,62}(?![\s\S])/u.test(name);
const templateVersion = "1.0.1";

/** npm names are not Frontspan project IDs. This label never selects a path. */
export function existingProjectSlug(packageName: unknown): string {
  const fallback = "frontspan-project";
  if (typeof packageName !== "string") return fallback;
  const unscoped = packageName.startsWith("@")
    ? packageName.replace(/^@[a-z0-9._-]+\//iu, "")
    : packageName;
  const normalized = unscoped
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (!normalized) return fallback;
  const slug = /^[a-z]/u.test(normalized)
    ? normalized
    : `project-${normalized}`;
  return slug.slice(0, 63).replace(/-+$/u, "");
}

/** Materialize local fixture content from an approved preview; never fetch or install. */
export function materializeScaffoldCreation(
  preview: ScaffoldPreview,
  name: string,
) {
  if (
    preview.status !== "preview" ||
    preview.operation === "add" ||
    !validSlug(name)
  )
    return null;
  const modules = Object.fromEntries(
    ["codegen", "query", "validation", "bff"].map((module) => [
      module,
      preview.modules.some((selected) => selected === module),
    ]),
  );
  const config = {
    path: configPath,
    text: json({ schemaVersion: 1, project: { name }, modules }),
  } as const;
  if (
    !preview.files.some(
      ({ path, action }) => path === configPath && action === "create",
    )
  )
    return null;
  if (preview.operation === "init") return [config];
  if (
    preview.templateVersion !== templateVersion ||
    !preview.packageManager ||
    preview.scripts.action !== "create"
  )
    return null;

  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};
  const seen = new Set<string>();
  for (const intent of preview.dependencies) {
    const { package: pkg, version, action, section } = intent;
    if (
      action !== "add" ||
      !version ||
      !stableVersion(version) ||
      seen.has(pkg) ||
      (!frontspanPackages.some((known) => known === pkg) &&
        !["next", "react", "react-dom"].includes(pkg))
    )
      return null;
    seen.add(pkg);
    (section === "dependencies" ? dependencies : devDependencies)[pkg] =
      version;
  }
  if (
    !dependencies.next?.startsWith("16.") ||
    !/^19\.[23]\./u.test(dependencies.react ?? "") ||
    dependencies.react !== dependencies["react-dom"]
  )
    return null;
  const manifest = json({
    name,
    private: true,
    scripts: { dev: "next dev", build: "next build", start: "next start" },
    dependencies,
    devDependencies,
  });
  const files = templateFiles.flatMap((path) =>
    preview.files.some(
      (intent) => intent.path === path && intent.action === "create",
    )
      ? [{ path, text: path === "package.json" ? manifest : staticFiles[path] }]
      : [],
  );
  return files.some(({ path }) => path === "package.json")
    ? [...files, config]
    : null;
}
