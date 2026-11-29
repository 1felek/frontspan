import { resolveConfigPlan } from "./config-plan.js";
import type { EffectiveConfigOptions } from "./config-service.js";
import {
  applyTransaction,
  prepareTransaction,
  previewTransactionRecovery,
  recoverTransaction,
} from "./config-transaction.mjs";

export {
  inspectRevision,
  previewConfigEdit,
  previewMigration,
} from "./config-plan.js";

type Plan = Parameters<typeof resolveConfigPlan>[2];
type Receipt = Awaited<ReturnType<typeof prepareTransaction>>;
const prepared = new WeakMap<Receipt, Plan>();

function failed(error: unknown) {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  const reason =
    code === "TX_BUSY"
      ? "busy"
      : code === "TX_CONFLICT" ||
          code === "TX_REVALIDATE" ||
          (error instanceof Error && error.message === "stale")
        ? "conflict"
        : code === "TX_MANUAL" || code === "TX_IO"
          ? "recovery-required"
          : "invalid-plan";
  const currentRevision =
    error instanceof Error && "currentRevision" in error
      ? error.currentRevision
      : undefined;
  return {
    ok: false,
    reason,
    ...(typeof currentRevision === "string" ? { currentRevision } : {}),
  } as const;
}

/** Read-only. The caller must retain the receipt independently before requesting apply. */
export async function prepareConfigApply(
  root: string,
  options: EffectiveConfigOptions,
  plan: Plan,
  expectedDigest: string,
) {
  try {
    const checked = await resolveConfigPlan(
      root,
      options,
      plan,
      expectedDigest,
    );
    const receipt = checked.edits.length
      ? await prepareTransaction(checked.root, checked.edits)
      : null;
    if (receipt) prepared.set(receipt, plan);
    return { ok: true, receipt } as const;
  } catch (error) {
    return failed(error);
  }
}

export async function applyConfigPlan(
  root: string,
  options: EffectiveConfigOptions,
  plan: Plan,
  expectedDigest: string,
  receipt: Receipt | null,
) {
  try {
    const checked = await resolveConfigPlan(
      root,
      options,
      plan,
      expectedDigest,
    );
    if (checked.edits.length) {
      if (!receipt || prepared.get(receipt) !== plan)
        return { ok: false, reason: "invalid-plan" } as const;
      prepared.delete(receipt);
      await applyTransaction(
        checked.root,
        receipt,
        checked.edits,
        checked.revalidate,
        checked.verifyResult,
      );
    } else if (receipt !== null)
      return { ok: false, reason: "invalid-plan" } as const;
    return { ok: true, revision: plan.resultRevision } as const;
  } catch (error) {
    return failed(error);
  }
}

// Receipt provenance is a caller responsibility, including after a restart. Never
// accept recovery credentials from a project document, local journal, or remote client.
function recoveryFailure(error: unknown) {
  return {
    ok: false,
    reason: failed(error).reason === "busy" ? "busy" : "manual-recovery",
  } as const;
}
export async function previewRecovery(root: string, receipt?: Receipt) {
  if (!receipt) return { ok: false, reason: "manual-recovery" } as const;
  try {
    return {
      ok: true,
      ...(await previewTransactionRecovery(root, receipt)),
    } as const;
  } catch (error) {
    return recoveryFailure(error);
  }
}
export async function applyRecovery(
  root: string,
  receipt: Receipt | undefined,
  expectedStateDigest: string,
) {
  if (
    !receipt ||
    typeof expectedStateDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(expectedStateDigest)
  )
    return { ok: false, reason: "manual-recovery" } as const;
  try {
    return {
      ok: true,
      ...(await recoverTransaction(root, receipt, expectedStateDigest)),
    } as const;
  } catch (error) {
    return recoveryFailure(error);
  }
}
