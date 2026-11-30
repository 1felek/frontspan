export type PackageManager = "npm" | "pnpm";

export const frontspanPackages = [
  "@frontspan/cli",
  "@frontspan/codegen",
  "@frontspan/core",
  "@frontspan/http",
  "@frontspan/next",
  "@frontspan/openapi",
  "@frontspan/query",
] as const;

export type FrontspanPackage = (typeof frontspanPackages)[number];
export type EntryKind = "absent" | "file" | "directory" | "unsafe";
export type TargetKind = "absent" | "empty" | "populated" | "unknown";
export type AppDirectory = "app" | "src/app";

const messages = {
  ROOT_UNREADABLE:
    "Select an accessible directory or a missing target with an existing parent.",
  WORKSPACE_AMBIGUOUS:
    "Select a verified standalone project; workspace membership could not be ruled out.",
  MANIFEST_MISSING: "The selected project has no package.json.",
  MANIFEST_INVALID:
    "The selected package.json could not be safely read and interpreted.",
  MANAGER_AMBIGUOUS:
    "Select npm or pnpm explicitly; the package manager is ambiguous or unknown.",
  MANAGER_CONFLICT:
    "The package manager selection conflicts with local project evidence.",
  MANAGER_UNSUPPORTED:
    "An unsupported or unreadable package-manager marker is present.",
  NEXT_UNSUPPORTED:
    "A direct, locally installed, stable Next.js 16 dependency matching the manifest is required.",
  ROUTER_UNSUPPORTED:
    "A single App Router directory without a Pages Router directory is required.",
  LAYOUT_UNSAFE: "The project source layout could not be safely inspected.",
  TARGET_NOT_EMPTY: "Create requires a missing or empty target directory.",
  TARGET_NOT_PROJECT: "Init and add require an existing Next.js project.",
  TEMPLATE_UNAVAILABLE:
    "Supply approved metadata for a shipped Next.js template with exact supported pins.",
  MODULE_REQUIRED: "Select at least one Frontspan module to add.",
  MODULE_UNKNOWN: "Select only known Frontspan modules.",
  MODULE_UNAVAILABLE:
    "A requested module or its dependency is not available in the approved release.",
  PACKAGE_UNAVAILABLE:
    "A required package has no coherent approved release pin.",
  PACKAGE_CONFLICT:
    "Resolve the existing Frontspan dependency or override manually; preview will not change it.",
  CONFIG_REQUIRED:
    "Add requires an existing Frontspan config; initialize the project first.",
  CONFIG_CONFLICT:
    "Review the existing Frontspan files manually; preview will not adopt or overwrite them.",
  ROUTE_CONFLICT:
    "The Frontspan route prefix is occupied or ambiguous. Review URL ownership and choose an unoccupied path.",
} as const;

export interface ScaffoldDiagnostic {
  readonly code: keyof typeof messages;
  readonly message: string;
  readonly subject?:
    | FrontspanPackage
    | "frontspan.config.json"
    | "frontspan"
    | `${AppDirectory}/api/frontspan`;
}

export function diagnostic(
  code: ScaffoldDiagnostic["code"],
  subject?: ScaffoldDiagnostic["subject"],
): ScaffoldDiagnostic {
  return subject === undefined
    ? { code, message: messages[code] }
    : { code, message: messages[code], subject };
}

export interface DependencyFact {
  readonly declaration: "absent" | "exact" | "other";
  readonly declaredVersion: string | null;
  readonly section: "dependencies" | "devDependencies" | null;
  readonly overridden: boolean;
  readonly installedVersion: string | null;
  readonly installation: "absent" | "present" | "unknown";
}

export interface ProjectInspection {
  readonly target: TargetKind;
  readonly workspace: "standalone" | "ambiguous";
  readonly packageManager: PackageManager | null;
  readonly lockfiles: readonly PackageManager[];
  readonly nextVersion: string | null;
  readonly src: EntryKind;
  readonly appDirectory: AppDirectory | null;
  readonly frontspan: Readonly<
    Partial<Record<FrontspanPackage, DependencyFact>>
  >;
  readonly config: EntryKind;
  readonly configDirectory: EntryKind;
  readonly routePrefix: EntryKind;
  readonly diagnostics: readonly ScaffoldDiagnostic[];
}

// Redact ranges, tags, prereleases, URLs and arbitrary manifest text. Only numeric
// stable versions are useful to this preview, not a general semver parser.
export function stableVersion(value: unknown): string | null {
  return typeof value === "string" &&
    /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?![\s\S])/u.test(
      value,
    )
    ? value
    : null;
}
