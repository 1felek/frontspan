import {
  loadEffectiveConfig,
  type ConfigDiagnostic,
  type FrozenPresetEvidence,
} from "@frontspan/core/config";

type ValidationRequest = Readonly<{
  projectRoot: string;
  profile?: string;
  environmentProfile?: string;
}>;

export type LoadPresetEvidence = (
  projectRoot: string,
) => Promise<readonly FrozenPresetEvidence[]>;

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

export async function validateProject(
  { projectRoot, profile, environmentProfile }: ValidationRequest,
  loadPresetEvidence: LoadPresetEvidence,
): Promise<ValidationResult> {
  let evidence: readonly FrozenPresetEvidence[];
  try {
    evidence = await loadPresetEvidence(projectRoot);
  } catch {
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

  try {
    const result = await loadEffectiveConfig(projectRoot, {
      evidence,
      profile,
      environmentProfile,
    });
    if (!result.ok) return result;
    return { ok: true, profile: result.config.profile };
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
}
