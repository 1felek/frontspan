import { openInspectionRoot } from "./inspection-fs.mjs";
import {
  dependencyDeclarations,
  overriddenPackages,
  parseManifest,
  validDependencySections,
} from "./manifest.js";
import {
  diagnostic,
  frontspanPackages,
  stableVersion,
  type AppDirectory,
  type DependencyFact,
  type EntryKind,
  type FrontspanPackage,
  type PackageManager,
  type ProjectInspection,
  type ScaffoldDiagnostic,
} from "./model.js";

export type { ProjectInspection } from "./model.js";

type InspectionRoot = Awaited<ReturnType<typeof openInspectionRoot>>;
type Report = (code: ScaffoldDiagnostic["code"]) => void;

const isManager = (value: unknown): value is PackageManager =>
  value === "npm" || value === "pnpm";

async function inspectManager(
  fs: InspectionRoot,
  selected: unknown,
  declared: unknown,
  report: Report,
): Promise<{
  packageManager: PackageManager | null;
  lockfiles: PackageManager[];
}> {
  const markers = [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ] as const;
  const [npm, shrinkwrap, pnpm, ...other] = await Promise.all(
    markers.map((path) => fs.kind(path)),
  );
  const lockfiles: PackageManager[] = [];
  if (npm === "file" || shrinkwrap === "file") lockfiles.push("npm");
  if (pnpm === "file") lockfiles.push("pnpm");

  const manager =
    typeof declared === "string"
      ? /^(npm|pnpm)@([^+]+)(?:\+sha(?:224|256|384|512)\.[0-9a-f]+)?$/u.exec(
          declared,
        )
      : null;
  const pinned =
    manager &&
    manager[0] === declared &&
    stableVersion(manager[2]) &&
    isManager(manager[1])
      ? manager[1]
      : null;
  let packageManager: PackageManager | null = null;
  if (
    [npm, shrinkwrap, pnpm].some(
      (kind) => kind !== "file" && kind !== "absent",
    ) ||
    other.some((kind) => kind !== "absent") ||
    (declared !== undefined && pinned === null) ||
    (selected !== undefined && !isManager(selected))
  ) {
    report("MANAGER_UNSUPPORTED");
  } else if (
    (selected && pinned && selected !== pinned) ||
    (lockfiles.length === 1 &&
      ((selected && selected !== lockfiles[0]) ||
        (pinned && pinned !== lockfiles[0])))
  ) {
    report("MANAGER_CONFLICT");
  } else if (lockfiles.length === 2 && !selected) {
    report("MANAGER_AMBIGUOUS");
  } else {
    packageManager =
      (isManager(selected) ? selected : pinned) ?? lockfiles[0] ?? null;
    if (!packageManager) report("MANAGER_AMBIGUOUS");
  }
  return { packageManager, lockfiles };
}

async function installedPackage(
  fs: InspectionRoot,
  name: string,
  allowPnpmLink: boolean,
): Promise<Pick<DependencyFact, "installation" | "installedVersion">> {
  try {
    const text = await fs.installedManifest(name, allowPnpmLink);
    if (text === undefined)
      return { installation: "absent", installedVersion: null };
    const manifest = parseManifest(text);
    const version = stableVersion(manifest.version);
    if (manifest.name === name && version)
      return { installation: "present", installedVersion: version };
  } catch {
    // Never surface the rejected link, manifest values or parser errors.
  }
  return { installation: "unknown", installedVersion: null };
}

function matchingNext(declared: unknown, installed: string): boolean {
  if (!installed.startsWith("16.") || typeof declared !== "string")
    return false;
  if (["16", "16.x", "16.*"].includes(declared)) return true;
  const prefix = declared[0];
  if (prefix !== "^" && prefix !== "~") return declared === installed;
  const minimum = stableVersion(declared.slice(1));
  if (!minimum) return false;
  const [major, minor, patch] = installed.split(".").map(Number);
  const [minMajor, minMinor, minPatch] = minimum.split(".").map(Number);
  return (
    major === minMajor &&
    (minor === minMinor
      ? patch >= minPatch
      : prefix === "^" && minor > minMinor)
  );
}

/** Inspect only a caller-selected root. No CLI output or preset evidence is produced. */
export async function inspectProject(
  root: string,
  options: { readonly packageManager?: PackageManager } = {},
): Promise<ProjectInspection> {
  const diagnostics: ScaffoldDiagnostic[] = [];
  const report: Report = (code) => diagnostics.push(diagnostic(code));
  const frontspan: Partial<Record<FrontspanPackage, DependencyFact>> = {};
  const defaults = {
    workspace: "ambiguous",
    packageManager: null,
    lockfiles: [],
    nextVersion: null,
    src: "unsafe",
    appDirectory: null,
    frontspan,
    config: "unsafe",
    configDirectory: "unsafe",
    routePrefix: "unsafe",
    diagnostics,
  } as const;

  let fs: InspectionRoot;
  let target: Awaited<ReturnType<InspectionRoot["targetKind"]>>;
  try {
    fs = await openInspectionRoot(root);
    target = await fs.targetKind();
  } catch {
    report("ROOT_UNREADABLE");
    return { ...defaults, target: "unknown" };
  }

  // An inaccessible ancestor is no more conclusive than a detected marker.
  const possibleWorkspace = await fs
    .hasPossibleWorkspaceParent()
    .catch(() => true);
  if (target !== "populated") {
    if (possibleWorkspace) report("WORKSPACE_AMBIGUOUS");
    if (
      options.packageManager !== undefined &&
      !isManager(options.packageManager)
    )
      report("MANAGER_UNSUPPORTED");
    return {
      ...defaults,
      target,
      workspace: possibleWorkspace ? "ambiguous" : "standalone",
      packageManager: isManager(options.packageManager)
        ? options.packageManager
        : null,
      src: "absent",
      config: "absent",
      configDirectory: "absent",
      routePrefix: "absent",
    };
  }

  let manifest: Record<string, unknown> | undefined;
  let overridden: ReadonlySet<string> = new Set();
  try {
    const text = await fs.readManifest("package.json");
    if (text === undefined) report("MANIFEST_MISSING");
    else {
      const decoded = parseManifest(text);
      if (!validDependencySections(decoded))
        throw new Error("Invalid manifest dependency declarations");
      overridden = overriddenPackages(decoded, ["next", ...frontspanPackages]);
      manifest = decoded;
    }
  } catch {
    report("MANIFEST_INVALID");
  }
  const workspaceMarker = await fs.kind("pnpm-workspace.yaml");
  const workspace =
    possibleWorkspace ||
    workspaceMarker !== "absent" ||
    !manifest ||
    Object.hasOwn(manifest, "workspaces")
      ? "ambiguous"
      : "standalone";
  if (workspace === "ambiguous") report("WORKSPACE_AMBIGUOUS");

  const manager = await inspectManager(
    fs,
    options.packageManager,
    manifest?.packageManager,
    report,
  );
  const allowPnpmLink = manager.packageManager === "pnpm";
  const next = await installedPackage(fs, "next", allowPnpmLink);
  if (manifest) {
    const declared = dependencyDeclarations(manifest, "next");
    if (
      declared.length !== 1 ||
      overridden.has("next") ||
      !["dependencies", "devDependencies"].includes(declared[0].section) ||
      !next.installedVersion ||
      !matchingNext(declared[0].value, next.installedVersion)
    )
      report("NEXT_UNSUPPORTED");

    for (const name of frontspanPackages) {
      const entries = dependencyDeclarations(manifest, name);
      const section = entries.length === 1 ? entries[0].section : null;
      const supportedSection =
        section === "dependencies" || section === "devDependencies"
          ? section
          : null;
      const declaredVersion = supportedSection
        ? stableVersion(entries[0].value)
        : null;
      const installed = await installedPackage(fs, name, allowPnpmLink);
      frontspan[name] = {
        declaration: !entries.length
          ? "absent"
          : declaredVersion
            ? "exact"
            : "other",
        declaredVersion,
        section: supportedSection,
        overridden: overridden.has(name),
        ...installed,
      };
    }
  }

  const [src, app, pages, srcApp, srcPages, config, configDirectory] =
    await Promise.all(
      [
        "src",
        "app",
        "pages",
        "src/app",
        "src/pages",
        "frontspan.config.json",
        "frontspan",
      ].map((path) => fs.kind(path)),
    );
  const layouts: [AppDirectory, EntryKind][] = [
    ["app", app],
    ["src/app", srcApp],
  ];
  const present = layouts.filter(([, kind]) => kind === "directory");
  let appDirectory: AppDirectory | null = null;
  if (
    [src, app, pages, srcApp, srcPages].some(
      (kind) => kind !== "absent" && kind !== "directory",
    )
  ) {
    report("LAYOUT_UNSAFE");
  } else if (
    present.length !== 1 ||
    pages !== "absent" ||
    srcPages !== "absent"
  ) {
    report("ROUTER_UNSUPPORTED");
  } else {
    appDirectory = present[0][0];
  }
  let routePrefix: EntryKind = "unsafe";
  if (appDirectory) {
    routePrefix = await fs.kind(`${appDirectory}/api/frontspan`);
    if (
      routePrefix === "absent" &&
      ((await fs.mayAliasRoute(appDirectory)) ||
        (await fs.mayAliasRoute(`${appDirectory}/api`)))
    )
      routePrefix = "unsafe";
  }
  return {
    ...manager,
    target,
    workspace,
    nextVersion: next.installedVersion,
    src,
    appDirectory,
    frontspan,
    config,
    configDirectory,
    routePrefix,
    diagnostics,
  };
}
