import {
  applyReviewedSync,
  applyReviewedSyncRecovery,
  prepareReviewedSync,
  previewReviewedSyncRecovery,
} from "./live-transaction.js";
import {
  capturePair,
  consistent,
  current,
  previewOfflineSync,
  previewWithProject,
  type PreviewOfflineSyncInput,
  type PreviewOfflineSyncResult,
} from "./read.js";

export {
  checkOfflineSync,
  offlineReplayPins,
  previewOfflineSync,
} from "./read.js";
export {
  previewReviewedSyncRecovery as previewOfflineRecovery,
  applyReviewedSyncRecovery as applyOfflineRecovery,
};

type Receipt = Parameters<typeof applyReviewedSync>[1];
const preparedHere = new WeakSet<Receipt>();
type Preview = Extract<PreviewOfflineSyncResult, { ok: true }>;
type Intent = "compatible" | "reviewed";
type ApprovalRequest = Readonly<{
  projectRoot: string;
  intent: Intent;
  classification: Preview["classification"];
  planDigest: string;
}>;
type ApprovalEvidence = Readonly<{
  compatibleOptIn?: boolean;
  priorPlanApproved?: boolean;
  gitReviewVerified?: boolean;
}>;
// Only a trusted embedding may provide this in-memory source. It is not read
// from project files, a flag, a plan digest, or authored policy.
type VerifyAuthority = (
  request: ApprovalRequest,
) => ApprovalEvidence | undefined | Promise<ApprovalEvidence | undefined>;
const failed = (
  reason: "authorization-unavailable" | "not-authorized" | "stale",
) => ({ ok: false as const, reason });
const digest = /^sha256:[a-f0-9]{64}$/u;

async function permitted(
  verify: VerifyAuthority,
  request: ApprovalRequest,
): Promise<boolean> {
  try {
    const evidence = await verify(request);
    return request.intent === "compatible"
      ? evidence?.compatibleOptIn === true
      : evidence?.priorPlanApproved === true &&
          evidence.gitReviewVerified === true;
  } catch {
    return false;
  }
}

/** Preview by default. An apply request is deliberately separate and needs a prior exact digest. */
export const runOfflineSync = previewOfflineSync;

export async function prepareOfflineApply(
  input: PreviewOfflineSyncInput,
  intent: Intent,
  originalDigest: string,
  verifyAuthority?: VerifyAuthority,
) {
  if (typeof verifyAuthority !== "function")
    return failed("authorization-unavailable");
  if (!digest.test(originalDigest)) return failed("stale");
  const preview = await previewWithProject(input);
  if (!preview.ok) return preview;
  if (preview.planDigest !== originalDigest) return failed("stale");
  const compatible =
    preview.classification === "compatible" ||
    preview.classification === "metadata-only";
  if (intent !== (compatible ? "compatible" : "reviewed"))
    return failed("not-authorized");
  try {
    const request = Object.freeze({
      projectRoot: preview.reader.root,
      intent,
      classification: preview.classification,
      planDigest: originalDigest,
    });
    if (!(await permitted(verifyAuthority, request)))
      return failed("not-authorized");
    await preview.reader.sameProject();
    const result = await prepareReviewedSync(
      request.projectRoot,
      input.options,
      originalDigest,
      async () => {
        // Core invokes this again under the one writer lock. The original
        // approved digest never changes, even if a fresh preview would succeed.
        if (!(await permitted(verifyAuthority, request)))
          throw new Error("Cannot revalidate prior Sync intent");
        await preview.reader.sameProject();
        const project = await current({ ...input, root: request.projectRoot });
        if (!project) throw new Error("Cannot revalidate project");
        const sides = await capturePair(input, project);
        if (!sides || !(await consistent(project, input)))
          throw new Error("Cannot revalidate prior Sync intent");
        return sides;
      },
    );
    if (result.ok) preparedHere.add(result.receipt);
    return result;
  } catch {
    return failed("not-authorized");
  }
}

/** The caller retains the original receipt outside the checkout before invoking apply. */
export async function applyOfflineSync(root: string, receipt: Receipt) {
  if (!preparedHere.delete(receipt)) return failed("not-authorized");
  return applyReviewedSync(root, receipt);
}
