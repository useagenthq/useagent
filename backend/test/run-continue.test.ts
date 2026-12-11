import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setArtifactStorageForTest } from "../src/artifacts/storage";
import { db } from "../src/db/client";
import { runs, userUploads } from "../src/db/schema";
import { getThreadProviderSessionState, getThreadSandbox } from "../src/runs/repo";
import { buildThreadPreamble } from "../src/runs/thread-history";
import { InMemoryArtifactStorage } from "./in-memory-artifact-storage";
import { createOrgSession, fetchApi, json, type OrgSession, waitFor } from "./helpers";

const storage = new InMemoryArtifactStorage();
let owner: OrgSession;
let outsider: OrgSession;

async function runRow(id: string) {
  const [row] = await db.select().from(runs).where(eq(runs.id, id)).limit(1);
  return row!;
}

async function uploadRows(runId: string) {
  return db.select().from(userUploads).where(eq(userUploads.runId, runId));
}

/** Create a root run on `opencode`, wait for it to settle, attach a retained
 *  sandbox + native session + usage-limit failure metadata so tests exercise
 *  continuation against realistic failed-run state. */
async function failedUsageLimitRun(options: {
  readonly withAttachment?: boolean;
  readonly resetAt?: string | null;
} = {}): Promise<string> {
  const attachmentIds: string[] = [];
  if (options.withAttachment) {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "spec.txt", { type: "text/plain" }));
    const uploaded = await fetchApi("/api/uploads", { method: "POST", cookies: owner.cookies, body: form });
    expect(uploaded.status).toBe(201);
    const { upload } = (await uploaded.json()) as { upload: { id: string } };
    attachmentIds.push(upload.id);
  }
  const created = await json<{ id: string }>("/api/runs", {
    method: "POST",
    cookies: owner.cookies,
    body: {
      prompt: "implement the feature in src/app.ts",
      engine: "opencode",
      ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
      permission_mode: "auto-accept-edits",
    },
  });
  expect(created.status).toBe(201);
  const id = created.body.id;
  await waitFor(async () => {
    const row = await runRow(id);
    return row.status !== "queued" && row.status !== "running";
  });
  await db
    .update(runs)
    .set({
      status: "failed",
      summary: "Usage limit reached for this provider. Continue on another engine or wait until the limit resets.",
      failureMeta: { kind: "usage_limit", reset_at: options.resetAt ?? "2026-12-08T08:00:00.000Z" },
      sandboxId: `sbx-${id.slice(0, 8)}`,
      engineSessionId: `ses-opencode-${id.slice(0, 8)}`,
    })
    .where(eq(runs.id, id));
  return id;
}

function continueRun(
  runId: string,
  body: Record<string, unknown>,
  key: string | null,
  session: OrgSession = owner,
) {
  return json<{ id?: string; error?: string; message?: string; reason?: string }>(
    `/api/runs/${runId}/continue`,
    {
      method: "POST",
      cookies: session.cookies,
      headers: key ? { "Idempotency-Key": key } : {},
      body,
    },
  );
}

beforeAll(async () => {
  owner = await createOrgSession("continue-owner");
  outsider = await createOrgSession("continue-outsider");
  setArtifactStorageForTest(storage);
});

afterAll(() => {
  setArtifactStorageForTest(null);
});

describe("POST /api/runs/:id/continue", () => {
  test("continues a usage-limited run on another engine, preserving context, sandbox, uploads, and thread memory", async () => {
    const failedId = await failedUsageLimitRun({ withAttachment: true });
    const failed = await runRow(failedId);
    const [sourceUpload] = await uploadRows(failedId);

    const continued = await continueRun(failedId, { engine: "claude" }, "continue-1");
    expect(continued.status).toBe(201);
    const nextRun = await runRow(continued.body.id!);

    expect(nextRun.id).not.toBe(failedId);
    expect(nextRun.threadId).toBe(failed.threadId);
    expect(nextRun.parentRunId).toBe(failedId);
    expect(nextRun.prompt).toBe(failed.prompt);
    expect(nextRun.engine).toBe("claude");
    expect(nextRun.permissionMode).toBe("auto-accept-edits");

    // Failed run keeps its own history, failure metadata, and upload.
    const failedAfter = await runRow(failedId);
    expect(failedAfter.status).toBe("failed");
    expect(failedAfter.failureMeta).toEqual({
      kind: "usage_limit",
      reset_at: "2026-12-08T08:00:00.000Z",
    });
    const [copiedUpload] = await uploadRows(nextRun.id);
    expect(copiedUpload?.id).not.toBe(sourceUpload!.id);
    expect(copiedUpload?.name).toBe("spec.txt");
    expect(copiedUpload?.storageKey).toBe(sourceUpload!.storageKey);

    // Retained sandbox stays bound to the thread regardless of engine switch.
    expect(await getThreadSandbox(failed.threadId)).toBe(failed.sandboxId);

    // New engine starts with a fresh native session (no cross-engine session leak).
    const claudeSession = await getThreadProviderSessionState(
      owner.orgId,
      failed.threadId,
      "claude",
      nextRun.id,
    );
    expect(claudeSession.binding).toBeNull();
    expect(claudeSession.legacySessionId).toBeNull();

    // Thread preamble carries the earlier turn so the new engine sees prior work.
    const preamble = await buildThreadPreamble(failed.threadId, nextRun.id);
    expect(preamble).toContain("implement the feature in src/app.ts");

    // Subsequent reply inherits the newly chosen engine until the member switches back.
    const followup = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      body: { prompt: "now add unit tests", parent_run_id: nextRun.id },
    });
    expect(followup.status).toBe(201);
    const followupRow = await runRow(followup.body.id);
    expect(followupRow.engine).toBe("claude");
    expect(followupRow.model).toBe(nextRun.model);

    // Member can switch back to the original engine explicitly.
    const switchedBack = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      body: {
        prompt: "switch back to opencode for final check",
        parent_run_id: followupRow.id,
        engine: "opencode",
        switch_engine: true,
      },
    });
    expect(switchedBack.status).toBe(201);
    const switchedBackRow = await runRow(switchedBack.body.id);
    expect(switchedBackRow.engine).toBe("opencode");
  });

  test("prevents duplicate continuations and replays the same idempotency key", async () => {
    const failedId = await failedUsageLimitRun();

    const first = await continueRun(failedId, { engine: "codex" }, "continue-dup-a");
    expect(first.status).toBe(201);

    // Same idempotency key replays the created run id cleanly.
    const replay = await continueRun(failedId, { engine: "codex" }, "continue-dup-a");
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(first.body.id);

    // A second distinct click on the already-continued run is refused.
    const duplicate = await continueRun(failedId, { engine: "claude" }, "continue-dup-b");
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe("run_not_latest");
  });

  test("enforces org ownership, failed status, and engine/model validation", async () => {
    const failedId = await failedUsageLimitRun();

    // Cross-org access is rejected with 404.
    const crossOrg = await continueRun(failedId, { engine: "claude" }, "cross-org", outsider);
    expect(crossOrg.status).toBe(404);

    // Missing idempotency key is rejected with 400.
    const noKey = await continueRun(failedId, { engine: "claude" }, null);
    expect(noKey.status).toBe(400);

    // Unknown engine is rejected with 400.
    const badEngine = await continueRun(failedId, { engine: "nonexistent" }, "bad-engine");
    expect(badEngine.status).toBe(400);

    // Disallowed model for target engine is rejected with 400.
    const badModel = await continueRun(
      failedId,
      { engine: "claude", model: "not-a-real-claude-model" },
      "bad-model",
    );
    expect(badModel.status).toBe(400);
  });
});
