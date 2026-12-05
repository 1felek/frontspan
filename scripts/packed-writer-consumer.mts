// Copied into a clean consumer by smoke-consumer.mjs, compiled there and run
// against the packed package (no workspace imports or path aliases).
import * as sync from "@frontspan/core/sync-transaction";
import type {
  SyncApplyReceipt,
  SyncPlanEvidence,
} from "@frontspan/core/sync-transaction";
import * as writer from "@frontspan/core/config-writer";
import type {
  ConfigApplyReceipt,
  ConfigEditPlan,
  ConfigEditRequest,
} from "@frontspan/core/config-writer";
import type { EffectiveConfigOptions } from "@frontspan/core/config";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const api = [
  "applyConfigPlan",
  "applyRecovery",
  "inspectRevision",
  "prepareConfigApply",
  "previewConfigEdit",
  "previewRecovery",
] as const;
check(
  Object.keys(writer).sort().join() === api.join(),
  "Unexpected writer exports",
);
const options: EffectiveConfigOptions = { evidence: [] };
const base = await writer.inspectRevision(".", options);
check(base.ok, "Revision inspection failed");
const doc = base.documents.find((d) => d.file === "frontspan.config.json");
check(doc, "Missing authored config");
const edit = {
  file: doc.file,
  expectedDigest: doc.digest,
  text: JSON.stringify({
    schemaVersion: 1,
    project: { name: "packed-writer" },
  }),
};
const request: ConfigEditRequest = {
  baseRevision: base.revision,
  edits: [edit],
};
for (const file of [
  "package.json",
  "frontspan/resources/absent.json",
  "../outside.json",
]) {
  const denied = await writer.previewConfigEdit(".", options, {
    ...request,
    edits: [{ ...edit, file }],
  });
  check(!denied.ok, "Non-authored target accepted");
}
const preview = await writer.previewConfigEdit(".", options, request);
check(preview.ok, "Edit preview failed");
const plan: ConfigEditPlan = preview.plan;
const prepared = await writer.prepareConfigApply(
  ".",
  options,
  plan,
  plan.digest,
);
check(prepared.ok && prepared.receipt, "Expected a non-empty replacement");
const receipt: ConfigApplyReceipt = prepared.receipt;
const forged = await writer.applyConfigPlan(
  ".",
  options,
  { ...plan },
  plan.digest,
  receipt,
);
check(!forged.ok, "Copied plan accepted");
const applied = await writer.applyConfigPlan(
  ".",
  options,
  plan,
  plan.digest,
  receipt,
);
check(
  applied.ok && applied.revision === plan.resultRevision,
  "Confirmed apply failed",
);
const fresh = await writer.inspectRevision(".", options);
check(
  fresh.ok &&
    fresh.revision === applied.revision &&
    fresh.revision !== base.revision,
  "Revision did not advance",
);
const recovery = await writer.previewRecovery(".");
check(
  !recovery.ok && recovery.reason === "manual-recovery",
  "Missing recovery receipt accepted",
);
const rollback = await writer.applyRecovery(".", undefined, plan.digest);
check(
  !rollback.ok && rollback.reason === "manual-recovery",
  "Unconfirmed recovery accepted",
);

// Resolve the separate NodeNext declarations in the installed tarball without
// widening the configuration writer API above.
type SyncPrepare = typeof sync.prepareSyncApply;
const checkSyncDeclaration = (
  prepare: SyncPrepare,
  receipt: SyncApplyReceipt,
  evidence: SyncPlanEvidence,
) => [prepare, receipt.version, evidence.planText] as const;
void checkSyncDeclaration;
