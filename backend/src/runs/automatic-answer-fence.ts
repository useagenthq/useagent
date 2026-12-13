import { hasRunCancelIntent } from "../commands/cancel";
import { db, type Executor } from "../db/client";
import { runSettlementFence } from "./provider-events";

/** Whether a run still takes an automatic approval answer: it is queued or running
 *  and Stop has not recorded its intent. The settlement fence reads the run row for
 *  share first, the row acceptRunCancel takes for update before it records Stop, so
 *  in the transaction an answer is written from, Stop either committed before this
 *  read and is seen, or waits until the answer is out. */
export async function runTakesAutomaticAnswer(
  orgId: string | null | undefined,
  runId: string,
  exec: Executor = db,
): Promise<boolean> {
  if (!(await runSettlementFence(runId)(exec))) return false;
  return !orgId || !(await hasRunCancelIntent(orgId, runId, exec));
}
