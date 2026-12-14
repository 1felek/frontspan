import { loadEffectiveConfig } from "@frontspan/core/config";
import type { ReplaySide } from "@frontspan/codegen/sync-read";
import type {
  Digest,
  Fault,
  Result,
  StudioReadService,
} from "@frontspan/studio/server";
import type { LoadPresetEvidence, ValidationRequest } from "./validation.js";

// Only an embedding test harness supplies these captures. The CLI never does.
export type StudioEvidence = Readonly<{
  baseline: () => Promise<ReplaySide | undefined>;
  candidate: () => Promise<ReplaySide | undefined>;
}>;

const codes = {
  "invalid-config": "CONFIG_INVALID",
  "evidence-unavailable": "EVIDENCE_UNAVAILABLE",
  "invalid-baseline": "BASELINE_INVALID",
  "invalid-transition": "TRANSITION_INVALID",
  "ownership-conflict": "OWNERSHIP_CONFLICT",
  stale: "STALE",
  "result-too-large": "RESULT_TOO_LARGE",
} as const;

function fail<F extends Fault>(
  reason: F,
): Extract<Result<never, F>, { ok: false }> {
  return {
    ok: false,
    reason,
    diagnostics: [{ code: codes[reason], severity: "error" }],
  };
}

async function provision(capture: StudioEvidence["baseline"] | undefined) {
  try {
    return await capture?.();
  } catch {
    return undefined;
  }
}

export function createStudioReadService(
  { projectRoot, profile, environmentProfile }: ValidationRequest,
  loadPresetEvidence: LoadPresetEvidence,
  syncEvidence?: StudioEvidence,
): StudioReadService {
  async function effective(signal: AbortSignal) {
    signal.throwIfAborted();
    let presets;
    try {
      presets = await loadPresetEvidence(projectRoot);
    } catch {
      return fail("evidence-unavailable");
    }
    signal.throwIfAborted();
    const options = { profile, environmentProfile, evidence: presets.evidence };
    const result = await loadEffectiveConfig(projectRoot, options);
    if (!result.ok) {
      return fail(
        result.diagnostics.some(
          ({ code, phase }) =>
            code === "CFG_PRESET_EVIDENCE" ||
            code === "CFG_PRESET_INTEGRITY" ||
            (code === "CFG_PRESET_INVALID" && phase === "load"),
        )
          ? "evidence-unavailable"
          : "invalid-config",
      );
    }
    signal.throwIfAborted();
    try {
      await presets.verifyInstall?.();
    } catch {
      return fail("evidence-unavailable");
    }
    signal.throwIfAborted();
    return { ok: true as const, config: result.config, options };
  }

  return {
    async project({ signal }) {
      const result = await effective(signal);
      if (!result.ok) return result;
      const { config } = result;
      return {
        ok: true,
        data: {
          configVersion: 1,
          profile: config.profile,
          resources: config.resources.map(({ id }) => ({ id })),
          endpoints: config.endpoints.map(
            ({ id, resourceId, executionMode }) => ({
              id,
              resourceId,
              mode: executionMode,
            }),
          ),
          diagnostics: [],
        },
      };
    },
    async check({ signal }) {
      signal.throwIfAborted();
      const baseline = await provision(syncEvidence?.baseline);
      if (!baseline) return fail("evidence-unavailable");
      const result = await effective(signal);
      if (!result.ok)
        return fail(
          result.reason === "invalid-config"
            ? "invalid-baseline"
            : result.reason,
        );
      const { checkOfflineSync } = await import("@frontspan/codegen/sync-read");
      signal.throwIfAborted();
      const check = await checkOfflineSync({
        root: projectRoot,
        options: result.options,
        captureBaseline: () => baseline,
      });
      return check.ok
        ? { ok: true, data: { status: "clean" } }
        : fail(check.reason);
    },
    async preview({ signal }) {
      signal.throwIfAborted();
      const baseline = await provision(syncEvidence?.baseline);
      if (!baseline) return fail("evidence-unavailable");
      signal.throwIfAborted();
      const candidate = await provision(syncEvidence?.candidate);
      if (!candidate) return fail("evidence-unavailable");
      const result = await effective(signal);
      if (!result.ok)
        return fail(
          result.reason === "invalid-config"
            ? "invalid-baseline"
            : result.reason,
        );
      const { previewOfflineSync } =
        await import("@frontspan/codegen/sync-read");
      signal.throwIfAborted();
      const preview = await previewOfflineSync({
        root: projectRoot,
        options: result.options,
        captureBaseline: () => baseline,
        captureCandidate: () => candidate,
      });
      if (!preview.ok) return fail(preview.reason);
      if (!/^sha256:[a-f0-9]{64}$/u.test(preview.planDigest))
        throw new Error("Invalid digest from offline Sync");
      const changes = {
        "metadata-only": 0,
        compatible: 0,
        "review-required": 0,
        breaking: 0,
      };
      for (const { severity } of preview.changes) changes[severity]++;
      return {
        ok: true,
        data: {
          classification: preview.classification,
          planDigest: preview.planDigest as Digest,
          impact: {
            endpointIds: preview.impact.endpoints,
            artifactCount: preview.impact.artifacts.length,
          },
          changes,
        },
      };
    },
  };
}
