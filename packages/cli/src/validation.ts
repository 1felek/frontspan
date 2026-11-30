import {
  loadEffectiveConfig,
  type ConfigDiagnostic,
  type FrozenPresetEvidence,
} from "@frontspan/core/config";

export type ValidationRequest = Readonly<{
  projectRoot: string;
  profile?: string;
  environmentProfile?: string;
}>;

export type PresetApproval = Readonly<{
  evidence: readonly FrozenPresetEvidence[];
  verifyInstall?: () => Promise<void>;
}>;

export type LoadPresetEvidence = (
  projectRoot: string,
) => Promise<PresetApproval>;

type ValidationDiagnostic =
  | ConfigDiagnostic
  | Readonly<{
      code: "CLI_PRESET_EVIDENCE_UNAVAILABLE" | "CLI_VALIDATION_FAILED";
      severity: "error";
      message: string;
    }>;

type ValidationResult =
  | { readonly ok: true; readonly profile: string | null }
  | {
      readonly ok: false;
      readonly diagnostics: readonly ValidationDiagnostic[];
    };

function evidenceFailure(): ValidationResult {
  // Provider errors can contain raw paths, configuration, or credentials.
  return {
    ok: false,
    diagnostics: [
      {
        code: "CLI_PRESET_EVIDENCE_UNAVAILABLE",
        severity: "error",
        message: "Could not obtain approved frozen preset evidence.",
      },
    ],
  };
}

export async function validateProject(
  { projectRoot, profile, environmentProfile }: ValidationRequest,
  loadPresetEvidence: LoadPresetEvidence,
): Promise<ValidationResult> {
  let approval: PresetApproval;
  try {
    approval = await loadPresetEvidence(projectRoot);
  } catch {
    return evidenceFailure();
  }

  let result: Awaited<ReturnType<typeof loadEffectiveConfig>>;
  try {
    result = await loadEffectiveConfig(projectRoot, {
      evidence: approval.evidence,
      profile,
      environmentProfile,
    });
  } catch {
    return {
      ok: false,
      diagnostics: [
        {
          code: "CLI_VALIDATION_FAILED",
          severity: "error",
          message: "Could not complete offline configuration validation.",
        },
      ],
    };
  }
  if (!result.ok) return result;
  try {
    await approval.verifyInstall?.();
  } catch {
    return evidenceFailure();
  }
  return { ok: true, profile: result.config.profile };
}
