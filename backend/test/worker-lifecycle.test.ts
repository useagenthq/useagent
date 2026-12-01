import { asc, count, eq } from "drizzle-orm";
import { describe, expect, test } from "bun:test";
import { beginEngineRun, createStepEmitter } from "../src/worker";
import { createRun, getRunWithSteps } from "../src/runs/repo";
import { DEV_ORG_ID } from "../src/dev-org";
import { db } from "../src/db/client";
import { runs, steps } from "../src/db/schema";

const ORG_ID = DEV_ORG_ID;

describe("real engine lifecycle", () => {
  test("publishes a durable preparation row before adapter-owned work", async () => {
    const runId = crypto.randomUUID();
    await createRun({
      id: runId,
      prompt: "inspect the repository",
      model: "test-model",
      engine: "opencode",
      orgId: ORG_ID,
      userId: null,
      parentRunId: null,
      threadId: runId,
      repos: [],
      memoryScope: "org",
    });

    const nextStep = await beginEngineRun(runId, runId, ORG_ID);
    const run = await getRunWithSteps(ORG_ID, runId);

    expect(nextStep).toBe(1);
    expect(run?.status).toBe("running");
    expect(run?.steps).toHaveLength(1);
    expect(run?.steps[0]).toMatchObject({
      idx: 0,
      kind: "task",
      label: "Preparing context and runtime…",
      chip: "boot",
    });
    expect(JSON.parse(run?.steps[0]?.code_json ?? "null")).toEqual({ phase: "preparing" });
  });

  test("stops emitting steps after the run row is deleted", async () => {
    const runId = crypto.randomUUID();
    await createRun({
      id: runId,
      prompt: "emit worker steps",
      model: "test-model",
      engine: "opencode",
      orgId: ORG_ID,
      userId: null,
      parentRunId: null,
      threadId: runId,
      repos: [],
      memoryScope: "org",
    });
    const [created] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId));
    expect(created?.id).toBe(runId);

    const emit = createStepEmitter(runId, 4);
    const insertedId = await emit({ kind: "task", label: "Existing run step" });
    expect(typeof insertedId).toBe("string");
    const secondInsertedId = await emit({ kind: "task", label: "Second existing run step" });
    expect(typeof secondInsertedId).toBe("string");
    const beforeDelete = await db
      .select({ idx: steps.idx, label: steps.label })
      .from(steps)
      .where(eq(steps.runId, runId))
      .orderBy(asc(steps.idx));
    expect(beforeDelete).toEqual([
      { idx: 4, label: "Existing run step" },
      { idx: 5, label: "Second existing run step" },
    ]);

    // There is no product delete path; remove the restrictive child row before the run.
    await db.delete(steps).where(eq(steps.runId, runId));
    await db.delete(runs).where(eq(runs.id, runId));

    await expect(emit({ kind: "task", label: "Deleted run step" })).resolves.toBeUndefined();
    const [afterDelete] = await db
      .select({ rows: count() })
      .from(steps)
      .where(eq(steps.runId, runId));
    expect(afterDelete?.rows).toBe(0);
  });
});
