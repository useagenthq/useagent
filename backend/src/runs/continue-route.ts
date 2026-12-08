import type { Hono } from "hono";
import { idempotencyKeyRefusal, isReservedIdempotencyKey } from "../bots/handoff-keys";
import { findCommandByKey } from "../commands/repo";
import type { AppEnv } from "../http";
import { UPLOAD_TTL_MS } from "../uploads/ingest";
import { copyRunUploadsForUser, listRunUploads } from "../uploads/repo";
import { getCustomerRunForOrg, getLatestThreadRun } from "./repo";
import { runModelAndEngine, type RunCreateBody } from "./run-create-policy";
import { handleRunCreate } from "./routes";

/** POST /:id/continue - continue a failed latest run on another engine (and
 *  optional model) in the same thread, preserving the retained sandbox,
 *  repository state, thread context, uploads, memory scope, permission mode
 *  and pinned skill. Routes through handleRunCreate -> acceptExistingThreadFollowup
 *  -> acceptRunCommand under the thread lifecycle lock with requireCurrentHead
 *  so concurrent clicks cannot create duplicate continuations, while the
 *  caller's Idempotency-Key makes retries idempotent. Subsequent turns in the
 *  thread inherit the new engine and model from this run until the member
 *  switches back. */
export function registerRunContinueRoute(routes: Hono<AppEnv>): void {
  routes.post("/:id/continue", async (c) => {
    const orgId = c.get("orgId");
    const run = await getCustomerRunForOrg(orgId, c.req.param("id"));
    if (!run) return c.json({ error: "run not found" }, 404);
    if (run.status !== "failed") return c.json({ error: "run_not_failed", status: run.status }, 409);
    if (run.commandName) {
      return c.json(
        { error: "not_continuable", reason: "Commands can't be continued on another engine. Run the command again from the composer." },
        409,
      );
    }

    let rawBody: Record<string, unknown>;
    try {
      const parsed: unknown = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "invalid JSON body" }, 400);
      }
      rawBody = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }

    const selection = runModelAndEngine({ engine: rawBody.engine, model: rawBody.model });
    if (!selection.ok) return c.json({ error: selection.error }, 400);
    if (!selection.engine) {
      return c.json({ error: "engine is required" }, 400);
    }

    const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
    if (!idempotencyKey) return c.json(idempotencyKeyRefusal("idempotency_key_required"), 400);
    if (isReservedIdempotencyKey(idempotencyKey)) {
      return c.json(idempotencyKeyRefusal("reserved_idempotency_key"), 400);
    }

    // A retried click replays the run it created, which is now newer than the
    // failed one; only a first attempt must target the thread's newest run.
    const earlier = await findCommandByKey(orgId, idempotencyKey);
    const replay = earlier?.runId != null && earlier.threadId === run.threadId;
    if (!replay && (await getLatestThreadRun(orgId, run.threadId))?.id !== run.id) {
      return c.json(
        { error: "run_not_latest", reason: "Only the newest turn can be continued on another engine." },
        409,
      );
    }

    const userId = c.get("userId");
    if (!userId && (await listRunUploads(run.id)).length > 0) {
      return c.json({ error: "authenticated user required for attachments" }, 401);
    }
    const attachments = userId
      ? await copyRunUploadsForUser({
          runId: run.id,
          orgId,
          userId,
          seed: `continue:${orgId}:${userId}:${idempotencyKey}`,
          expiresAt: new Date(Date.now() + UPLOAD_TTL_MS),
        })
      : [];

    const body: RunCreateBody = {
      prompt: run.prompt,
      engine: selection.engine,
      ...(selection.model ? { model: selection.model } : {}),
      ...(rawBody.reasoning_effort !== undefined ? { reasoning_effort: rawBody.reasoning_effort } : {}),
      parent_run_id: run.id,
      memory_scope: run.memoryScope,
      permission_mode: run.permissionMode,
      ...(run.skillId ? { skill: { id: run.skillId, version: run.skillVersion } } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    return handleRunCreate(c, {
      body,
      allowEngineSwitch: true,
      requireCurrentHead: !replay,
    });
  });
}
