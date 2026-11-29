import {
  diagnostic,
  frontspanPackages,
  stableVersion,
  type AppDirectory,
  type DependencyFact,
  type FrontspanPackage,
  type PackageManager,
  type ProjectInspection,
  type ScaffoldDiagnostic,
} from "./model.js";

const moduleOrder = ["core", "codegen", "query", "validation", "bff"] as const;
type ScaffoldModule = (typeof moduleOrder)[number];
const moduleGraph: Readonly<
  Record<
    ScaffoldModule,
    {
      requires: readonly ScaffoldModule[];
      packages: readonly FrontspanPackage[];
    }
  >
> = {
  core: { requires: [], packages: ["@frontspan/core", "@frontspan/cli"] },
  codegen: {
    requires: ["core"],
    packages: ["@frontspan/openapi", "@frontspan/codegen", "@frontspan/http"],
  },
  query: { requires: ["codegen"], packages: ["@frontspan/query"] },
  validation: { requires: ["codegen"], packages: [] },
  bff: { requires: ["core"], packages: ["@frontspan/http", "@frontspan/next"] },
};

const templateFiles = [
  ".gitignore",
  "README.md",
  "package.json",
  "tsconfig.json",
  "next.config.ts",
  "app/layout.tsx",
  "app/page.tsx",
  "src/app/layout.tsx",
  "src/app/page.tsx",
] as const;
type TemplateFile = (typeof templateFiles)[number];
const templateScripts = ["dev", "build", "start"] as const;
type TemplateScript = (typeof templateScripts)[number];

/** Compile-time metadata from an approved shipped template, never app input. */
export interface ApprovedTemplate {
  readonly version: string;
  readonly packageManager: PackageManager;
  readonly appDirectory: AppDirectory;
  readonly files: readonly TemplateFile[];
  readonly scripts: readonly TemplateScript[];
  readonly peers: Readonly<Record<"next" | "react" | "react-dom", string>>;
}

/** Missing approvals assert no availability; lockfile presence is not approval. */
export interface ApprovedScaffoldInputs {
  readonly release?: {
    readonly version: string;
    readonly modules: readonly ScaffoldModule[];
    readonly packages: Readonly<Partial<Record<FrontspanPackage, string>>>;
  };
  readonly template?: ApprovedTemplate;
}

export interface ScaffoldRequest {
  readonly operation: "init" | "create" | "add";
  readonly modules: readonly string[];
}

interface DependencyIntent {
  readonly package: FrontspanPackage | "next" | "react" | "react-dom";
  readonly section: "dependencies" | "devDependencies";
  readonly version: string | null;
  readonly action: "add" | "keep" | "conflict" | "unavailable";
}

interface FileIntent {
  readonly path: TemplateFile | "frontspan.config.json";
  readonly action:
    "create" | "review-config-edit" | "review-dependencies" | "conflict";
}

export interface ScaffoldPreview {
  readonly status: "preview" | "blocked";
  readonly operation: ScaffoldRequest["operation"];
  readonly packageManager: PackageManager | null;
  readonly preserveLockfiles: readonly PackageManager[];
  readonly templateVersion: string | null;
  readonly modules: readonly ScaffoldModule[];
  readonly unavailableModules: readonly ScaffoldModule[];
  readonly dependencies: readonly DependencyIntent[];
  readonly files: readonly FileIntent[];
  readonly scripts:
    | { readonly action: "preserve" }
    | { readonly action: "create"; readonly names: readonly TemplateScript[] };
  readonly instructions: readonly string[];
  readonly diagnostics: readonly ScaffoldDiagnostic[];
}

function isModule(module: string): module is ScaffoldModule {
  return moduleOrder.some((known) => known === module);
}

function checkedTemplate(
  template?: ApprovedTemplate,
): ApprovedTemplate | undefined {
  if (
    !template ||
    !stableVersion(template.version) ||
    (template.packageManager !== "npm" && template.packageManager !== "pnpm") ||
    (template.appDirectory !== "app" && template.appDirectory !== "src/app")
  )
    return undefined;
  const { files, scripts, appDirectory, peers } = template;
  const knownFiles = new Set<string>(templateFiles);
  if (
    files.some((path) => !knownFiles.has(path)) ||
    new Set(files).size !== files.length ||
    !files.includes("package.json") ||
    !files.includes(`${appDirectory}/layout.tsx`) ||
    !files.includes(`${appDirectory}/page.tsx`)
  )
    return undefined;
  const otherDirectory = appDirectory === "app" ? "src/app" : "app";
  if (
    files.some((path) => path.startsWith(`${otherDirectory}/`)) ||
    scripts.length !== templateScripts.length ||
    !templateScripts.every((script) => scripts.includes(script))
  )
    return undefined;
  if (
    !stableVersion(peers.next)?.startsWith("16.") ||
    !/^19\.[23]\./u.test(stableVersion(peers.react) ?? "") ||
    peers.react !== peers["react-dom"]
  )
    return undefined;
  return template;
}

function compatibleDependency(
  fact: DependencyFact | undefined,
  version: string | null,
): boolean {
  return (
    !!version &&
    fact?.overridden === false &&
    fact.declaration === "exact" &&
    fact.declaredVersion === version &&
    (fact.installation === "absent" || fact.installedVersion === version)
  );
}

/** Pure preview only. A preview is never authorization or a writer input. */
export function planScaffold(
  facts: ProjectInspection,
  request: ScaffoldRequest,
  approved: ApprovedScaffoldInputs = {},
): ScaffoldPreview {
  const diagnostics = [...facts.diagnostics];
  const report = (
    code: ScaffoldDiagnostic["code"],
    subject?: ScaffoldDiagnostic["subject"],
  ) => diagnostics.push(diagnostic(code, subject));
  const instructions: string[] = [];
  const files: FileIntent[] = [];
  const dependencies: DependencyIntent[] = [];
  const selected = new Set<ScaffoldModule>();
  function include(module: ScaffoldModule) {
    if (selected.has(module)) return;
    selected.add(module);
    for (const dependency of moduleGraph[module].requires) include(dependency);
  }
  include("core");
  if (request.operation === "add" && request.modules.length === 0)
    report("MODULE_REQUIRED");
  for (const name of request.modules) {
    if (isModule(name)) include(name);
  }
  if (request.modules.some((name) => !isModule(name))) report("MODULE_UNKNOWN");
  const modules = moduleOrder.filter((module) => selected.has(module));
  const release = approved.release;
  const releaseVersion = stableVersion(release?.version);
  const available = new Set<ScaffoldModule>();
  for (const module of modules) {
    if (
      releaseVersion &&
      release?.modules.includes(module) &&
      moduleGraph[module].requires.every((required) => available.has(required))
    )
      available.add(module);
  }
  const unavailableModules = modules.filter((module) => !available.has(module));
  if (unavailableModules.length) report("MODULE_UNAVAILABLE");

  const create = request.operation === "create";
  const template = create ? checkedTemplate(approved.template) : undefined;
  let packageManager = facts.packageManager;
  let scripts: ScaffoldPreview["scripts"] = { action: "preserve" };
  let appDirectory = facts.appDirectory;
  if (create) {
    const emptyTarget = facts.target === "absent" || facts.target === "empty";
    if (!emptyTarget) report("TARGET_NOT_EMPTY");
    if (!template) report("TEMPLATE_UNAVAILABLE");
    if (template && emptyTarget) {
      if (packageManager && packageManager !== template.packageManager)
        report("MANAGER_CONFLICT");
      else packageManager = template.packageManager;
      appDirectory = template.appDirectory;
      for (const path of templateFiles) {
        if (template.files.includes(path))
          files.push({ path, action: "create" });
      }
      for (const name of ["next", "react", "react-dom"] as const) {
        dependencies.push({
          package: name,
          section: "dependencies",
          version: template.peers[name],
          action: "add",
        });
      }
      scripts = { action: "create", names: [...templateScripts] };
      files.push({ path: "frontspan.config.json", action: "create" });
    }
  } else if (facts.target !== "populated") {
    report("TARGET_NOT_PROJECT");
  } else if (
    request.operation === "init" &&
    facts.config === "absent" &&
    facts.configDirectory === "absent"
  ) {
    files.push({ path: "frontspan.config.json", action: "create" });
  } else if (
    request.operation === "add" &&
    facts.config === "file" &&
    (facts.configDirectory === "directory" ||
      facts.configDirectory === "absent")
  ) {
    files.push({ path: "frontspan.config.json", action: "review-config-edit" });
    instructions.push(
      "Have the core writer validate configuration ownership and revision before any edit.",
    );
  } else {
    const subject =
      facts.config === "absent" && facts.configDirectory !== "absent"
        ? "frontspan"
        : "frontspan.config.json";
    report(
      request.operation === "add" && facts.config === "absent"
        ? "CONFIG_REQUIRED"
        : "CONFIG_CONFLICT",
      subject,
    );
    files.push({ path: "frontspan.config.json", action: "conflict" });
  }

  const needed = new Set(
    modules.flatMap((module) => moduleGraph[module].packages),
  );
  for (const name of frontspanPackages) {
    const fact = facts.frontspan[name];
    if (!needed.has(name)) {
      if (
        !create &&
        releaseVersion &&
        fact &&
        (fact.overridden ||
          fact.declaration !== "absent" ||
          fact.installation !== "absent") &&
        !compatibleDependency(fact, releaseVersion)
      )
        report("PACKAGE_CONFLICT", name);
      continue;
    }
    const section =
      name === "@frontspan/cli" ||
      name === "@frontspan/codegen" ||
      name === "@frontspan/openapi"
        ? "devDependencies"
        : "dependencies";
    const approvedPin =
      releaseVersion && release?.packages[name] === releaseVersion
        ? releaseVersion
        : null;
    const version = modules.some(
      (module) =>
        available.has(module) && moduleGraph[module].packages.includes(name),
    )
      ? approvedPin
      : null;
    let action: DependencyIntent["action"];
    if (!version) {
      action = "unavailable";
      if (!approvedPin) report("PACKAGE_UNAVAILABLE", name);
    } else if (
      create ||
      (fact?.overridden === false &&
        fact.declaration === "absent" &&
        fact.installation === "absent")
    ) {
      action = "add";
    } else if (
      compatibleDependency(fact, version) &&
      (fact?.section === section || fact?.section === "dependencies")
    ) {
      action = "keep";
    } else {
      action = "conflict";
      report("PACKAGE_CONFLICT", name);
    }
    dependencies.push({
      package: name,
      section: action === "keep" && fact?.section ? fact.section : section,
      version,
      action,
    });
  }
  if (
    !create &&
    facts.target === "populated" &&
    dependencies.some(({ action }) => action === "add")
  ) {
    files.push({ path: "package.json", action: "review-dependencies" });
  }

  if (selected.has("query"))
    instructions.push(
      "Manually add or reuse the app's QueryClient provider; do not replace an existing provider or upgrade peers.",
    );
  if (selected.has("bff") && appDirectory) {
    const route = `${appDirectory}/api/frontspan` as const;
    if (!create && facts.routePrefix !== "absent")
      report("ROUTE_CONFLICT", route);
    instructions.push(
      `Verify URL ownership for ${route}, including aliases and rewrites, then wire the route and existing authentication adapter manually. Preview creates no route or auth configuration.`,
    );
  }

  return {
    status:
      diagnostics.length === 0 &&
      packageManager &&
      facts.workspace === "standalone"
        ? "preview"
        : "blocked",
    operation: request.operation,
    packageManager,
    preserveLockfiles: (["npm", "pnpm"] as const).filter((manager) =>
      facts.lockfiles.includes(manager),
    ),
    templateVersion: template?.version ?? null,
    modules,
    unavailableModules,
    dependencies,
    files,
    scripts,
    instructions,
    diagnostics,
  };
}
