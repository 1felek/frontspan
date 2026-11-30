import { inspectProject } from "./scaffold/inspect.js";
import { frontspanPackages } from "./scaffold/model.js";
import {
  validateProject,
  type LoadPresetEvidence,
  type ValidationRequest,
} from "./validation.js";

export type DoctorData = Awaited<ReturnType<typeof diagnoseProject>>["data"];

function error(code: string, message: string) {
  return { code, message, severity: "error" } as const;
}

function supportedNode(version: string) {
  // Keep the supported patch floors in sync with the CLI package engines.
  if (!/^\d+\.\d+\.\d+$/u.test(version)) return false;
  const [major, minor, patch] = version.split(".").map(Number);
  return (
    (major === 24 && (minor > 22 || (minor === 22 && patch >= 3))) ||
    (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  );
}

export async function diagnoseProject(
  request: ValidationRequest,
  nodeVersion: string,
  loadPresetEvidence: LoadPresetEvidence,
) {
  const validation = await validateProject(request, loadPresetEvidence);
  const inspection = await inspectProject(request.projectRoot).catch(
    () => null,
  );
  const diagnostics = [
    ...(supportedNode(nodeVersion)
      ? []
      : [
          error(
            "CLI_NODE_UNSUPPORTED",
            "Use a supported Node.js version: 24.22.3 or 26.13.1, or a newer version on either release line.",
          ),
        ]),
    ...(inspection?.diagnostics.map(({ code, message }) =>
      error(code, message),
    ) ?? [
      error(
        "CLI_DOCTOR_INSPECTION_FAILED",
        "Could not complete read-only project inspection.",
      ),
    ]),
    ...(validation.ok ? [] : validation.diagnostics),
  ];
  if (
    inspection &&
    inspection.target !== "populated" &&
    !inspection.diagnostics.length
  ) {
    diagnostics.push(
      error(
        "CLI_PROJECT_MISSING",
        "Select an existing Next.js project with --cwd.",
      ),
    );
  }
  for (const name of frontspanPackages) {
    const fact = inspection?.frontspan[name];
    if (!fact) continue;
    if (
      fact.overridden ||
      fact.installation === "unknown" ||
      (fact.declaration !== "absent" &&
        (fact.declaration !== "exact" ||
          fact.declaredVersion !== fact.installedVersion))
    ) {
      diagnostics.push(
        error(
          "CLI_MODULE_UNVERIFIED",
          `Check that ${name} is pinned directly to its installed version without overrides.`,
        ),
      );
    }
  }
  return {
    ok: diagnostics.length === 0,
    diagnostics,
    data: {
      nodeVersion,
      project: inspection && {
        workspace: inspection.workspace,
        packageManager: inspection.packageManager,
        nextVersion: inspection.nextVersion,
        appDirectory: inspection.appDirectory,
        modules: inspection.frontspan,
      },
      configuration: validation.ok
        ? { ok: true as const, profile: validation.profile }
        : { ok: false as const },
    },
  };
}
