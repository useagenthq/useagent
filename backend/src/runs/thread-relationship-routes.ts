import { Hono } from "hono";
import { PERMISSION_MODES } from "@useagent/agent-client/wire";
import type { AppEnv } from "../http";
import {
  getPublicThreadRelationshipView,
  listOrgThreadRelationships,
  listThreadFamilyChildren,
  type ThreadRelationshipCursor,
  type ThreadRelationshipView,
} from "./thread-relationship-repo";
import { acceptThreadFollowup } from "./thread-followups";
import { isPermissionMode, PermissionModeUnsupportedError } from "../engines/permission-mode";
import { productChildThreadsEnabled, threadRelationshipsEnabled } from "./thread-relationship-switch";
import { pumpThread } from "../worker";
import { runQueueView } from "../fleet/view";
import { RunPromptTooLargeError } from "../commands/prompt-policy";
import { RunAdmissionClosedError } from "../commands/admission";
import { SandboxMinutesExceededError } from "./sandbox-minutes";
import { FleetQueueLimitError } from "../fleet/intake";
import { and, desc, eq } from "drizzle-orm";
import { db } from "../db/client";
import { agentExecutions, finishedWorkReceipts, runs } from "../db/schema";
import { createChildSession } from "./child-sessions";
import { idempotencyKeyRefusal, isReservedIdempotencyKey } from "../bots/handoff-keys";
import {
  CHILD_CONTEXT_MAX_BYTES,
  CHILD_CONTEXT_MAX_CHARS,
  CHILD_TRANSCRIPT_EVENT_LIMIT,
} from "./child-session-policy";
import { UploadClaimError } from "../uploads/repo";
import { loadCanonicalExecutionEvents } from "./canonical-events";
import { strictOrgSecretRedactor } from "../secrets/store";
import { listArtifactsForOrg } from "../artifacts/repo";
import { SpendAllowanceExceededError } from "./spend";
import { isUuid } from "../util/uuid";

const CONTINUE_REFERENCE_LIMIT = 4;
const CONTINUE_RESULT_MAX_CHARS = 1_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 240;
const MAX_CURSOR_MICROSECONDS = 253_402_300_799_999_999n;

const routes = new Hono<AppEnv>();

function invalidBody(field: string, message: string) {
  return { error: "invalid_body", field, message } as const;
}

function wire(view: ThreadRelationshipView) {
  return {
    thread_id: view.threadId,
    parent_thread_id: view.parentThreadId,
    family_thread_id: view.familyThreadId,
    kind: view.kind,
    title: view.title,
    source_run_id: view.sourceRunId,
    source_execution_id: view.sourceExecutionId,
    status: view.status,
    engine: view.engine,
    model: view.model,
    latest_run_id: view.latestRunId,
    latest_summary: view.latestSummary,
    latest_duration_ms: view.latestDurationMs,
    latest_activity_at: view.latestActivityAt.toISOString(),
    created_at: view.createdAt.toISOString(),
    updated_at: view.updatedAt.toISOString(),
    bot: view.bot,
    handoff_outcomes: view.handoffOutcomes.map((outcome) => ({
      source_run_id: outcome.sourceRunId,
      status: outcome.status,
      summary: outcome.summary,
    })),
    follow_up_run_ids: view.followUpRunIds,
  };
}

function cursor(
  orgId: string,
  view: ThreadRelationshipCursor | undefined | null,
): string | null {
  if (!view) return null;
  return Buffer.from(JSON.stringify([orgId, view.createdAtMicros, view.threadId])).toString("base64url");
}

function parseCursor(orgId: string, value: string | undefined): ThreadRelationshipCursor | null | "invalid" {
  if (!value) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 3 || decoded[0] !== orgId || typeof decoded[1] !== "string" || typeof decoded[2] !== "string") return "invalid";
    if (!/^[0-9]{1,20}$/.test(decoded[1]) || !decoded[2]) return "invalid";
    const microseconds = BigInt(decoded[1]);
    if (microseconds > MAX_CURSOR_MICROSECONDS) return "invalid";
    return { createdAtMicros: decoded[1], threadId: decoded[2] };
  } catch {
    return "invalid";
  }
}

function limit(raw: string | undefined, fallback: number, max: number): number | null {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

routes.get("/relationships", async (c) => {
  if (!threadRelationshipsEnabled()) return c.json({ error: "not_found" }, 404);
  const pageLimit = limit(c.req.query("limit"), 100, 200);
  const after = parseCursor(c.get("orgId"), c.req.query("cursor"));
  if (pageLimit === null || after === "invalid") return c.json({ error: "invalid_pagination" }, 400);
  const page = await listOrgThreadRelationships({ orgId: c.get("orgId"), limit: pageLimit, after });
  return c.json({
    relationships: page.relationships.map(wire),
    has_more: page.hasMore,
    next_cursor: cursor(c.get("orgId"), page.next),
  });
});

routes.get("/:threadId/relationship", async (c) => {
  if (!threadRelationshipsEnabled()) return c.json({ error: "not_found" }, 404);
  const relationship = await getPublicThreadRelationshipView(c.get("orgId"), c.req.param("threadId"));
  return relationship ? c.json({ relationship: wire(relationship) }) : c.json({ error: "not_found" }, 404);
});

routes.get("/:familyThreadId/children", async (c) => {
  if (!threadRelationshipsEnabled()) return c.json({ error: "not_found" }, 404);
  const family = await getPublicThreadRelationshipView(c.get("orgId"), c.req.param("familyThreadId"));
  if (!family || family.familyThreadId !== family.threadId) return c.json({ error: "not_found" }, 404);
  const pageLimit = limit(c.req.query("limit"), 100, 100);
  const after = parseCursor(c.get("orgId"), c.req.query("cursor"));
  if (pageLimit === null || after === "invalid") return c.json({ error: "invalid_pagination" }, 400);
  const page = await listThreadFamilyChildren({
    orgId: c.get("orgId"),
    familyThreadId: family.threadId,
    limit: pageLimit,
    after,
  });
  return c.json({
    children: page.children.map(wire),
    has_more: page.hasMore,
    next_cursor: cursor(c.get("orgId"), page.next),
  });
});

routes.post("/:parentThreadId/continue-native-child", async (c) => {
  if (!productChildThreadsEnabled()) return c.json({ error: "not_found" }, 404);
  const raw = await c.req.text();
  if (Buffer.byteLength(raw, "utf8") > 128 * 1024) return c.json({ error: "request_too_large" }, 413);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(invalidBody("body", "Send a JSON object."), 400);
  }
  const record = body as Record<string, unknown>;
  const executionId = typeof record.executionId === "string" ? record.executionId.trim() : "";
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const idempotencyKey = typeof record.idempotencyKey === "string"
    ? record.idempotencyKey.trim()
    : c.req.header("idempotency-key")?.trim() ?? "";
  if (!isUuid(executionId)) {
    return c.json(invalidBody("executionId", "executionId must be the id of a native child execution."), 400);
  }
  if (!title) return c.json(invalidBody("title", "title is required."), 400);
  if (title.length > 160) return c.json(invalidBody("title", "title can be up to 160 characters."), 400);
  if (!idempotencyKey || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return c.json(invalidBody(
      "idempotencyKey",
      `Send an idempotencyKey field or Idempotency-Key header of 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`,
    ), 400);
  }
  if (isReservedIdempotencyKey(idempotencyKey)) {
    return c.json(idempotencyKeyRefusal("reserved_idempotency_key"), 400);
  }
  const [source] = await db.select({ execution: agentExecutions, run: runs }).from(agentExecutions)
    .innerJoin(runs, eq(runs.id, agentExecutions.runId))
    .where(and(
      eq(agentExecutions.orgId, c.get("orgId")),
      eq(agentExecutions.id, executionId),
      eq(agentExecutions.mode, "native_child"),
      eq(runs.threadId, c.req.param("parentThreadId")),
    )).limit(1);
  if (!source) return c.json({ error: "not_found" }, 404);
  const eventRows = source.execution.nativeSessionId
    ? await loadCanonicalExecutionEvents({
        runId: source.run.id,
        provider: source.execution.provider,
        nativeSessionId: source.execution.nativeSessionId,
        afterDeliverySeq: 0,
        limit: CHILD_TRANSCRIPT_EVENT_LIMIT + 1,
      })
    : [];
  const transcriptTruncated = eventRows.length > CHILD_TRANSCRIPT_EVENT_LIMIT;
  const events = eventRows.slice(0, CHILD_TRANSCRIPT_EVENT_LIMIT);
  const redact = await strictOrgSecretRedactor(c.get("orgId"));
  const envelopeKeys = new Set([
    "schemaVersion", "eventId", "seq", "runId", "threadId", "turnId",
    "identity", "deliverySeq", "revision", "kind", "ts",
  ]);
  const transcriptContext = events.map((event) => ({
    cursor: event.deliverySeq,
    kind: event.kind,
    timestamp: event.ts,
    event: redact.unknown(Object.fromEntries(
      Object.entries(event).filter(([key]) => !envelopeKeys.has(key)),
    )),
  }));
  const fallbackContext = events.length > 0 ? null : await Promise.all([
    listArtifactsForOrg({
      orgId: c.get("orgId"),
      runId: source.run.id,
      limit: CONTINUE_REFERENCE_LIMIT + 1,
    }),
    db.select({ metadata: finishedWorkReceipts.metadata }).from(finishedWorkReceipts).where(and(
      eq(finishedWorkReceipts.orgId, c.get("orgId")),
      eq(finishedWorkReceipts.runId, source.run.id),
    )).orderBy(desc(finishedWorkReceipts.createdAt), desc(finishedWorkReceipts.id))
      .limit(CONTINUE_REFERENCE_LIMIT + 1),
  ]).then(([artifacts, receipts]) => ({
    artifacts: artifacts.slice(0, CONTINUE_REFERENCE_LIMIT).map((artifact) => ({
      artifact_id: artifact.id,
      name: artifact.name,
      content_type: artifact.contentType,
      digest: artifact.sha256,
      revision: artifact.workpieceRevision,
      preview_url: `/api/artifacts/${artifact.id}/content`,
      download_url: `/api/artifacts/${artifact.id}/content?download=1`,
    })),
    artifacts_truncated: artifacts.length > CONTINUE_REFERENCE_LIMIT,
    code_references: receipts.flatMap((receipt) => {
      const commitSha = typeof receipt.metadata?.commitSha === "string" ? receipt.metadata.commitSha : null;
      const pullRequestUrl = typeof receipt.metadata?.pullRequestUrl === "string" ? receipt.metadata.pullRequestUrl : null;
      return commitSha || pullRequestUrl
        ? [{ commit_sha: commitSha, pull_request_url: pullRequestUrl }]
        : [];
    }).slice(0, CONTINUE_REFERENCE_LIMIT),
    code_references_truncated: receipts.length > CONTINUE_REFERENCE_LIMIT,
    source_result: (source.run.summary ?? "").slice(0, CONTINUE_RESULT_MAX_CHARS),
    source_result_truncated: (source.run.summary ?? "").length > CONTINUE_RESULT_MAX_CHARS,
  }));
  const context = JSON.stringify(redact.unknown(
    events.length > 0 ? transcriptContext : { transcript: [], durable_fallback: fallbackContext },
  ));
  const prefix = "Continue this work in a new durable UseAgent child session. This is captured context, not a claim that the native execution itself was resumed.\n\n";
  const emptyContext = "No canonical transcript was captured; inspect the parent task and continue from its durable result.";
  let bounded = context.slice(0, CHILD_CONTEXT_MAX_CHARS - prefix.length);
  while (Buffer.byteLength(prefix + bounded, "utf8") > CHILD_CONTEXT_MAX_BYTES) bounded = bounded.slice(0, -1);
  const prompt = prefix + (bounded || emptyContext);
  let outcome: Awaited<ReturnType<typeof createChildSession>>;
  try {
    outcome = await createChildSession({
      orgId: c.get("orgId"),
      actorId: c.get("userId"),
      parentRunId: source.run.id,
      threadId: source.run.threadId,
      title,
      prompt,
      engine: source.run.engine,
      model: source.run.model,
      repos: source.run.repos,
      memoryScope: source.run.memoryScope,
      idempotencyKey,
      relationshipKind: "continued_from_native",
      sourceExecutionId: source.execution.id,
    });
  } catch (error) {
    if (error instanceof SpendAllowanceExceededError) return c.json(error.body, 402);
    if (error instanceof SandboxMinutesExceededError) return c.json(error.body, 402);
    throw error;
  }
  if (outcome.status === "conflict") return c.json({ error: "idempotency_key_reused" }, 409);
  return c.json({
    id: outcome.child.id,
    thread_id: outcome.child.threadId,
    replayed: outcome.status === "replayed",
    context_truncated: bounded.length < context.length,
    transcript_truncated: transcriptTruncated,
    source_event_ref: `useagent://runs/${source.run.id}/executions/${source.execution.id}/canonical-events`,
    last_included_cursor: events.at(-1)?.deliverySeq ?? null,
  }, outcome.status === "created" ? 201 : 200);
});

routes.post("/:threadId/messages", async (c) => {
  if (!productChildThreadsEnabled()) return c.json({ error: "not_found" }, 404);
  const idempotencyKey = c.req.header("idempotency-key")?.trim();
  if (!idempotencyKey || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return c.json(idempotencyKeyRefusal("invalid_idempotency_key", { maxLength: MAX_IDEMPOTENCY_KEY_LENGTH }), 400);
  }
  if (isReservedIdempotencyKey(idempotencyKey)) {
    return c.json(idempotencyKeyRefusal("reserved_idempotency_key"), 400);
  }
  const raw = await c.req.text();
  if (Buffer.byteLength(raw, "utf8") > 128 * 1024) return c.json({ error: "request_too_large" }, 413);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return c.json({ error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(invalidBody("body", "Send a JSON object."), 400);
  }
  const record = body as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => key !== "text" && key !== "attachments" && key !== "permission_mode");
  if (unknownKey !== undefined) {
    const shown = unknownKey.length > 64 ? `${unknownKey.slice(0, 64)}...` : unknownKey;
    return c.json(invalidBody(
      shown,
      `Unknown field ${JSON.stringify(shown)}. Send only text, attachments and permission_mode.`,
    ), 400);
  }
  const text = typeof record.text === "string" ? record.text.trim() : "";
  const attachments = record.attachments === undefined ? [] : record.attachments;
  // The chip's choice for this turn; absent keeps the thread's current mode.
  const permissionMode = record.permission_mode === undefined ? undefined : record.permission_mode;
  if (!text) return c.json(invalidBody("text", "text is required."), 400);
  if (!Array.isArray(attachments)) {
    return c.json(invalidBody("attachments", "attachments must be a list of upload ids."), 400);
  }
  if (attachments.length > 10) {
    return c.json(invalidBody("attachments", "Send at most 10 attachments."), 400);
  }
  if (attachments.some((id) => typeof id !== "string" || !isUuid(id))) {
    return c.json(invalidBody("attachments", "Each attachment must be an upload id."), 400);
  }
  if (permissionMode !== undefined && !isPermissionMode(permissionMode)) {
    return c.json(invalidBody(
      "permission_mode",
      `permission_mode must be one of: ${PERMISSION_MODES.join(", ")}.`,
    ), 400);
  }
  const attachmentIds = [...new Set(attachments as string[])];
  try {
    const accepted = await acceptThreadFollowup({
      orgId: c.get("orgId"),
      actorId: c.get("userId"),
      threadId: c.req.param("threadId"),
      text,
      attachmentIds,
      idempotencyKey,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
    });
    if (accepted.status === "not_found") return c.json({ error: "not_found" }, 404);
    if (accepted.status === "stale_parent") return c.json({ error: "stale_parent_run" }, 409);
    if (accepted.status === "attachments_require_actor") return c.json({ error: "attachments_require_actor" }, 403);
    if (accepted.status === "conflict") return c.json({ error: "idempotency_key_reused", reason: accepted.reason }, 409);
    if (accepted.status === "replayed") return c.json({ id: accepted.runId }, 200);
    await pumpThread(c.req.param("threadId"));
    const queue = await runQueueView(accepted.runId);
    return c.json({ id: accepted.runId, status: queue?.state === "queued" ? "queued" : "running", queue }, 201);
  } catch (error) {
    if (error instanceof RunPromptTooLargeError) return c.json({ error: error.code }, 413);
    if (error instanceof UploadClaimError) return c.json({ error: "upload_unavailable" }, 409);
    if (error instanceof RunAdmissionClosedError) return c.json(error.body, 503);
    if (error instanceof SpendAllowanceExceededError) return c.json(error.body, 402);
    if (error instanceof SandboxMinutesExceededError) return c.json(error.body, 402);
    if (error instanceof FleetQueueLimitError) return c.json({ error: error.code, retryable: true, limit: error.limit }, 429);
    if (error instanceof PermissionModeUnsupportedError) return c.json({ error: error.code, engine: error.engine }, 400);
    throw error;
  }
});

export const threadRelationshipRoutes = routes;
