import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../src/db/client";
import { runs } from "../src/db/schema";
import { DEV_ORG_ID } from "../src/dev-org";
import { createRun, runExists } from "../src/runs/repo";

describe("run existence", () => {
  test("returns true only while the run row exists", async () => {
    const runId = crypto.randomUUID();
    const unknownRunId = crypto.randomUUID();
    await createRun({
      id: runId,
      prompt: "check run existence",
      model: "test-model",
      engine: "mock",
      orgId: DEV_ORG_ID,
      userId: null,
      parentRunId: null,
      threadId: runId,
      repos: [],
      memoryScope: "org",
    });
    const [created] = await db.select({ id: runs.id }).from(runs).where(eq(runs.id, runId));
    expect(created?.id).toBe(runId);

    expect(await runExists(runId)).toBe(true);
    expect(await runExists(unknownRunId)).toBe(false);

    // There is no product delete path for a run without dependent rows.
    await db.delete(runs).where(eq(runs.id, runId));
    expect(await runExists(runId)).toBe(false);
  });
});
