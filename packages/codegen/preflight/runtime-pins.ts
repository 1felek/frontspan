import { sha256 } from "../src/internal/digest.mjs";
import { canonicalJson } from "../src/plan/canonical.js";
import { planGeneration } from "../src/plan/index.js";
import { directOperationDigest } from "../src/services/admission.js";
import { checkScope } from "../src/sync/capture-input.mjs";
import { verifyRuntimeCandidate } from "./runtime-snapshot.js";

type Inputs = Parameters<typeof verifyRuntimeCandidate>;
const fields = [
  "baselineCaptureDigest",
  "stagedRevision",
  "configDigest",
  "policyDigest",
  "rawDigest",
  "sourceDigest",
  "snapshotDigest",
  "exposedDigest",
  "typePlanInputDigest",
  "operationDigest",
] as const;
type Pins = Readonly<Record<(typeof fields)[number], string>>;
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);

// Never accept an IR, endpoint or plan from the caller in place of A3.
async function measure(...inputs: Inputs) {
  try {
    const verified = await verifyRuntimeCandidate(...inputs);
    if (!verified) return;
    const { baseline, candidate, rawDigest, sourceDigest } = verified;
    const { selectedIR, generatedRoot } = candidate;
    const plan = planGeneration({ ir: selectedIR, generatedRoot });
    if (!plan.ok) return;
    const typePlanInputDigest = plan.value.inputDigest;
    // Execution mode is not a type-plan input. The only permitted delta
    // must preserve this digest, but the operation includes direct execution.
    if (typePlanInputDigest !== baseline.typePlanInputDigest) return;
    const operationDigest = directOperationDigest(
      selectedIR,
      selectedIR.endpoints["widgets.read"],
    );
    if (!digest(operationDigest)) return;
    const pins: Pins = Object.freeze({
      baselineCaptureDigest: sha256(canonicalJson(baseline.capture)),
      stagedRevision: candidate.stagedRevision,
      configDigest: candidate.configDigest,
      policyDigest: candidate.policyDigest,
      rawDigest,
      sourceDigest,
      snapshotDigest: candidate.snapshotDigest,
      exposedDigest: candidate.exposedDigest,
      typePlanInputDigest,
      operationDigest,
    });
    if (!fields.every((key) => digest(pins[key]))) return;
    return { verified, pins };
  } catch {
    return undefined;
  }
}

/** Private measurement only. Neither these pins nor a match grants admission. */
export async function calculateRuntimePins(...inputs: Inputs) {
  return (await measure(...inputs))?.pins;
}

/** Compare independent expectations against a fresh replay, not a cached measurement. */
export async function verifyRuntimePins(expected: Pins, ...inputs: Inputs) {
  try {
    checkScope(expected, [...fields]);
    const detached = { ...expected };
    if (!fields.every((key) => digest(detached[key]))) return;
    const measured = await measure(...inputs);
    if (
      !measured ||
      !fields.every((key) => measured.pins[key] === detached[key])
    )
      return;
    const { verified, pins } = measured;
    return Object.freeze({
      ...verified,
      candidate: Object.freeze({
        ...verified.candidate,
        typePlanInputDigest: pins.typePlanInputDigest,
        operationDigest: pins.operationDigest,
      }),
    });
  } catch {
    return undefined;
  }
}
