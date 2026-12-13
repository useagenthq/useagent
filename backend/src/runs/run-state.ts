import type { RunFailureInfo } from "@useagent/agent-client/wire";
import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { runs, type RunStatus } from "../db/schema";
import { MODEL_QUALIFICATION_RUN_ORIGIN } from "./origin";

type RunRecord = typeof runs.$inferSelect;

export async function setRunStatus(id: string, status: RunStatus): Promise<void> {
  await db.update(runs).set({ status, updatedAt: new Date() }).where(eq(runs.id, id));
}

/** The worker arrived after a Stop settled the run: nothing to run, nothing to settle, nothing to pump. */
export class RunStoppedBeforeStartError extends Error {
  constructor() {
    super("the run was stopped before it started");
    this.name = "RunStoppedBeforeStartError";
  }
}

/** Move a run to running for its worker. A run a stop already settled stays settled and must not start. */
export async function markRunStarted(id: string): Promise<boolean> {
  const started = await db
    .update(runs)
    .set({ status: "running", updatedAt: new Date() })
    .where(and(eq(runs.id, id), inArray(runs.status, ["queued", "running"])))
    .returning({ id: runs.id });
  return started.length > 0;
}

/** Bind a trusted skill revision to the currently running tenant-scoped turn. */
export async function pinSkillToActiveRun(input: {
  runId: string;
  threadId: string;
  orgId: string;
  skillId: string;
  skillVersion: number;
  skillContentHash: string;
}): Promise<boolean> {
  const [row] = await db
    .update(runs)
    .set({
      skillId: input.skillId,
      skillVersion: input.skillVersion,
      skillContentHash: input.skillContentHash,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(runs.id, input.runId),
        eq(runs.threadId, input.threadId),
        eq(runs.orgId, input.orgId),
        eq(runs.status, "running"),
      ),
    )
    .returning({ id: runs.id });
  return Boolean(row);
}

/** Customer-facing lookup. Release canaries retain their authenticated direct
 * diagnostics, while autonomous model-qualification runs stay undiscoverable. */
export async function getCustomerRunForOrg(
  orgId: string,
  id: string,
  exec: Executor = db,
): Promise<RunRecord | null> {
  const [row] = await exec
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, id),
        eq(runs.orgId, orgId),
        or(isNull(runs.origin), ne(runs.origin, MODEL_QUALIFICATION_RUN_ORIGIN)),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function completeRun(
  id: string,
  status: RunStatus,
  summary: string,
  durationMs: number,
  exec: Executor = db,
  failureMeta: RunFailureInfo | null = null,
): Promise<boolean> {
  // The first finalizer wins; losing races must not enqueue terminal side effects.
  const terminalAt = new Date();
  const [row] = await exec
    .update(runs)
    .set({
      status,
      summary,
      failureMeta: status === "failed" ? failureMeta : null,
      durationMs,
      settledAt: terminalAt,
      updatedAt: terminalAt,
    })
    .where(and(eq(runs.id, id), inArray(runs.status, ["queued", "running"])))
    .returning({ id: runs.id });
  return Boolean(row);
}
