import { hasRunCancelIntent } from "../commands/cancel";
import { db, type Executor } from "../db/client";
import { reconcileClaimHeldForUpdate } from "./reconcile-queue";

/** Fence a recovered runtime answer on the durable Stop intent and reconcile claim. */
export async function canAnswerRecoveredApproval(
  input: { readonly orgId: string | null; readonly runId: string; readonly leaseUntil: Date },
  deadline: AbortController,
  exec: Executor = db,
): Promise<boolean> {
  const cancelled = !!input.orgId && await hasRunCancelIntent(input.orgId, input.runId, exec);
  const owned = !cancelled && await reconcileClaimHeldForUpdate(input.runId, input.leaseUntil, exec);
  if (cancelled || !owned) deadline.abort();
  return !cancelled && owned;
}
