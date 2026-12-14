import { loadEffectiveConfig } from "@frontspan/core/config";
import type { ReplaySide } from "@frontspan/codegen/sync-read";
import type {
  Digest,
  Fault,
  Result,
  StudioReadService,
} from "@frontspan/studio/server";
import type { LoadPresetEvidence, ValidationRequest } from "./validation.js";

type SuppliedSide = ReplaySide | undefined;
type EvidenceProvider = () => SuppliedSide | Promise<SuppliedSide>;
type DetachedCapture = (() => ReplaySide) | undefined;

// Only an embedding test harness supplies these captures. The CLI never does.
export type StudioEvidence = Readonly<{
  baseline: EvidenceProvider;
  candidate: EvidenceProvider;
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

// Match the existing Sync per-file and snapshot-set budgets at the copy boundary.
const maxFileBytes = 256 * 1024;
const maxSnapshotBytes = 8 * 1024 * 1024;
const maxResources = 1024;
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  Symbol.toStringTag,
)!.get as (this: unknown) => string | undefined;
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  "byteLength",
)!.get as (this: Uint8Array) => number;
const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get as (
  this: ReadonlyMap<unknown, unknown>,
) => number;

function invalidCapture(): never {
  throw new Error("Invalid offline Sync evidence");
}

function detachSettings(settings: ReplaySide["settings"]) {
  // Settings are plain data, including nested admission maps for some profiles.
  // Bound the copy itself instead of cloning an unchecked object graph.
  let budget = 8 * 1024 * 1024;
  function copy(value: unknown, depth: number): unknown {
    budget -= 16 + (typeof value === "string" ? value.length * 2 : 0);
    if (budget < 0 || depth > 8) return invalidCapture();
    if (
      value === null ||
      value === undefined ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      typeof value === "number"
    )
      return value;
    if (Array.isArray(value)) {
      const array: unknown[] = [];
      for (const item of value) array.push(copy(item, depth + 1));
      return array;
    }
    if (value instanceof Map) {
      const map = new Map<string, unknown>();
      for (const [key, item] of Map.prototype.entries.call(
        value,
      ) as MapIterator<[unknown, unknown]>) {
        if (typeof key !== "string") return invalidCapture();
        copy(key, depth + 1);
        map.set(key, copy(item, depth + 1));
      }
      return map;
    }
    if (typeof value !== "object") return invalidCapture();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      return invalidCapture();
    const fields: [string, unknown][] = [];
    for (const key in value) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !("value" in field)) return invalidCapture();
      copy(key, depth + 1);
      fields.push([key, copy(field.value, depth + 1)]);
    }
    return Object.fromEntries(fields);
  }
  return copy(settings, 0) as ReplaySide["settings"];
}

function detachSide({
  lockBytes,
  snapshots,
  settings,
}: ReplaySide): ReplaySide {
  if (mapSize.call(snapshots) > maxResources) return invalidCapture();
  const lock = copyBytes(lockBytes, maxFileBytes);
  const captured = new Map<string, Uint8Array>();
  let remaining = maxSnapshotBytes;
  for (const [id, bytes] of Map.prototype.entries.call(
    snapshots,
  ) as MapIterator<[string, Uint8Array]>) {
    if (typeof id !== "string" || id.length > 63) return invalidCapture();
    const snapshot = copyBytes(bytes, Math.min(maxFileBytes, remaining));
    remaining -= snapshot.byteLength;
    captured.set(id, snapshot);
  }
  return {
    lockBytes: lock,
    snapshots: captured,
    settings: detachSettings(settings),
  };
}

function copyBytes(source: Uint8Array, limit: number): Uint8Array {
  if (typedArrayTag.call(source) !== "Uint8Array") return invalidCapture();
  const length = typedArrayByteLength.call(source);
  if (length > limit) return invalidCapture();
  // Allocate only the checked length, even if a shared view grows during copy.
  const bytes = new Uint8Array(length);
  bytes.set(source);
  return bytes;
}

function detachCapture(supplied: SuppliedSide): DetachedCapture {
  if (!supplied) return undefined;
  try {
    const detached = detachSide(supplied);
    return () => detached;
  } catch {
    // Let Codegen retain role-specific invalid-evidence outcomes and precedence.
    return invalidCapture;
  }
}

function provision(
  capture: EvidenceProvider | undefined,
): DetachedCapture | Promise<DetachedCapture> {
  try {
    // Capture a direct return in the same turn; for a promise, capture in its
    // first fulfillment handler before another role or config can be loaded.
    const supplied = capture?.();
    if (
      supplied &&
      typeof supplied === "object" &&
      "then" in supplied &&
      typeof supplied.then === "function"
    )
      return supplied.then(detachCapture, () => undefined);
    return detachCapture(supplied as SuppliedSide);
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
        captureBaseline: baseline,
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
        captureBaseline: baseline,
        captureCandidate: candidate,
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
