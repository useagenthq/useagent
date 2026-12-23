import { and, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { db } from "../db/client";
import { commands, runs } from "../db/schema";
import { withTransientDbRetry } from "../db/transient-retry";
import { errorMessage } from "../util/error-message";

// Whether a turn's end is on record. A run's row reads running until its actor
// settles it, after a Stop and after a time limit alike, so the row alone never
// says that the turn ended. The record does, and the gateway, a process of its
// own, sees nothing else: run.cancel for a Stop (commands/cancel.ts) and
// run.time_limit for a time limit. The gateway's role reads both columns the
// check needs (db/gateway-grants.ts).

/** Kept apart from run.cancel, which also says that a member stopped the run. */
const RUN_TIME_LIMIT = "run.time_limit";
const TURN_END_KINDS = ["run.cancel", RUN_TIME_LIMIT];

/** SQL: a Stop or a time limit has ended the turn of the run whose id `runId` is. */
export function turnEndRecorded(runId: SQLWrapper): SQL {
  return sql`exists (select 1 from ${commands} where ${and(eq(commands.runId, runId), inArray(commands.kind, TURN_END_KINDS))})`;
}

/** Record that a time limit ended `runId`'s turn, unless it has settled. It waits for whoever holds
 *  the run's row, since the turn may go on asking for calls until it settles, and repeats a transient
 *  failure. Never rejects: the worker has aborted the turn already. */
export async function recordTurnTimeLimit(runId: string): Promise<void> {
  try {
    await withTransientDbRetry(`the time limit of run ${runId}`, () => db.transaction(async (tx) => {
      const [run] = await tx
        .select({ orgId: runs.orgId, threadId: runs.threadId })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.status, "running")))
        .for("key share");
      if (!run) return;
      await tx.insert(commands).values({
        // One record a run: a second limit, or a repeat after a lost answer, finds it there.
        id: `${RUN_TIME_LIMIT}:${runId}`,
        orgId: run.orgId,
        kind: RUN_TIME_LIMIT,
        runId,
        threadId: run.threadId,
        state: "completed",
      }).onConflictDoNothing({ target: commands.id });
    }));
  } catch (error) {
    console.error(`[turn-liveness] the time limit of run ${runId} was not recorded:`, errorMessage(error));
  }
}
