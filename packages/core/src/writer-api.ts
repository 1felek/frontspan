import type { prepareConfigApply, previewConfigEdit } from "./config-writer.js";

// Explicit allowlist: internal migration, filesystem and transaction APIs are
// not capabilities of this package entry point.
export {
  inspectRevision,
  previewConfigEdit,
  prepareConfigApply,
  applyConfigPlan,
  previewRecovery,
  applyRecovery,
} from "./config-writer.js";

export type ConfigEditRequest = Parameters<typeof previewConfigEdit>[2];
export type ConfigEditPlan = Extract<
  Awaited<ReturnType<typeof previewConfigEdit>>,
  { ok: true }
>["plan"];
export type ConfigApplyReceipt = NonNullable<
  Extract<
    Awaited<ReturnType<typeof prepareConfigApply>>,
    { ok: true }
  >["receipt"]
>;
