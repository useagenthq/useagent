import { db, type Executor } from "../db/client";
import { runTakesAutomaticAnswer } from "./automatic-answer-fence";
import { reconcileClaimHeldForUpdate } from "./reconcile-queue";

/** Fence a recovered runtime answer on the durable Stop intent and reconcile claim,
 *  in that order: the Stop check locks the run row first (see runTakesAutomaticAnswer). */
export async function canAnswerRecoveredApproval(
  input: { readonly orgId: string | null; readonly runId: string; readonly leaseUntil: Date },
  deadline: AbortController,
  exec: Executor = db,
): Promise<boolean> {
  const owned = await runTakesAutomaticAnswer(input.orgId, input.runId, exec)
    && await reconcileClaimHeldForUpdate(input.runId, input.leaseUntil, exec);
  if (!owned) deadline.abort();
  return owned;
}
