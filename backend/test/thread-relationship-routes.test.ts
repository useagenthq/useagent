import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createOrgSession, json, uid, waitFor } from "./helpers";
import { countOrgOpenAdmissions, countOrgQueuedAdmissions } from "../src/fleet/admission-repo";
import { createChildSession } from "../src/runs/child-sessions";
import { getRunForOrg } from "../src/runs/repo";
import { db } from "../src/db/client";
import { agentExecutions, commands, finishedWorkReceipts, member, runs, spendAccounts, threadRelationships } from "../src/db/schema";
import { CANONICAL_SCHEMA_VERSION } from "@useagent/agent-harness/canonical";
import { persistCanonicalEvents } from "../src/runs/canonical-events";
import { createArtifactRecord } from "../src/artifacts/repo";
import { and, eq, sql } from "drizzle-orm";
import { setRunAdmission } from "../src/commands/admission";

const rolloutEnv = new Map<string, string | undefined>();
beforeAll(() => {
  for (const key of ["THREAD_RELATIONSHIPS_WRITE", "THREAD_RELATIONSHIPS_READ", "PRODUCT_CHILD_THREADS", "PRODUCT_CHILD_CANARY_ORG_IDS"]) {
    rolloutEnv.set(key, process.env[key]);
  }
  process.env.THREAD_RELATIONSHIPS_WRITE = "on";
  process.env.THREAD_RELATIONSHIPS_READ = "read";
  process.env.PRODUCT_CHILD_THREADS = "on";
});

afterAll(() => {
  for (const [key, value] of rolloutEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("thread relationship routes", () => {
  test("serve bounded tenant-safe family data and share follow-up acceptance semantics", async () => {
    const owner = await createOrgSession("thread-family-owner");
    const stranger = await createOrgSession("thread-family-stranger");
    const root = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("root") },
      body: {
        prompt: "Use https://example.com as context for this root",
        engine: "mock",
        memory_scope: "personal",
      },
    });
    expect(root.status).toBe(201);
    const parent = await getRunForOrg(owner.orgId, root.body.id);
    if (!parent) throw new Error("root run missing");

    const makeChild = (title: string, key: string) => createChildSession({
      orgId: owner.orgId,
      actorId: parent.userId,
      parentRunId: parent.id,
      threadId: parent.threadId,
      title,
      prompt: `${title} task`,
      engine: parent.engine,
      model: parent.model,
      repos: parent.repos,
      memoryScope: parent.memoryScope,
      idempotencyKey: key,
    });
    const childA = await makeChild("Child A", "a");
    const childB = await makeChild("Child B", "b");
    if (childA.status === "conflict" || childB.status === "conflict") throw new Error("child conflict");
    await db.update(runs).set({
      summary: "S".repeat(1_100),
      durationMs: 1_250,
    }).where(eq(runs.id, childA.child.id));

    const relationship = await json<{
      relationship: {
        thread_id: string;
        status: string;
        latest_summary: string | null;
        latest_duration_ms: number | null;
      };
    }>(
      `/api/threads/${childA.child.threadId}/relationship`,
      { cookies: owner.cookies },
    );
    expect(relationship.status).toBe(200);
    expect(relationship.body.relationship.thread_id).toBe(childA.child.threadId);
    expect(relationship.body.relationship.latest_summary).toHaveLength(1_000);
    expect(relationship.body.relationship.latest_summary?.endsWith("…")).toBe(true);
    expect(relationship.body.relationship.latest_duration_ms).toBe(1_250);

    const family = await json<{ children: Array<{ thread_id: string }>; has_more: boolean }>(
      `/api/threads/${parent.threadId}/children?limit=100`,
      { cookies: owner.cookies },
    );
    expect(family.status).toBe(200);
    expect(new Set(family.body.children.map((child) => child.thread_id))).toEqual(
      new Set([childA.child.threadId, childB.child.threadId]),
    );
    const index = await json<{ relationships: Array<{ thread_id: string }>; has_more: boolean }>(
      "/api/threads/relationships?limit=200",
      { cookies: owner.cookies },
    );
    expect(index.status).toBe(200);
    expect(index.body.relationships.some((item) => item.thread_id === childA.child.threadId)).toBe(true);
    const forgedCursor = Buffer.from(
      JSON.stringify([owner.orgId, "04 DecFoo 1995", childA.child.threadId]),
    ).toString("base64url");
    expect((await json(
      `/api/threads/relationships?cursor=${encodeURIComponent(forgedCursor)}`,
      { cookies: owner.cookies },
    )).status).toBe(400);
    const overflowingCursor = Buffer.from(
      JSON.stringify([owner.orgId, "99999999999999999999", childA.child.threadId]),
    ).toString("base64url");
    expect((await json(
      `/api/threads/relationships?cursor=${encodeURIComponent(overflowingCursor)}`,
      { cookies: owner.cookies },
    )).status).toBe(400);

    expect((await json(`/api/threads/${childA.child.threadId}/relationship`, { cookies: stranger.cookies })).status).toBe(404);
    expect((await json(`/api/threads/${parent.threadId}/children`, { cookies: stranger.cookies })).status).toBe(404);

    const [execution] = await db.insert(agentExecutions).values({
      orgId: owner.orgId,
      runId: childA.child.id,
      sourceKey: `native:${crypto.randomUUID()}`,
      mode: "native_child",
      provider: "mock-provider",
      nativeSessionId: `native-${crypto.randomUUID()}`,
      status: "completed",
    }).returning();
    const [rootExecution] = await db.insert(agentExecutions).values({
      orgId: owner.orgId,
      runId: childA.child.id,
      sourceKey: `root:${crypto.randomUUID()}`,
      mode: "root",
      provider: "mock-provider",
      nativeSessionId: `root-${crypto.randomUUID()}`,
      status: "completed",
    }).returning();
    expect((await json(`/api/threads/${childA.child.threadId}/continue-native-child`, {
      method: "POST",
      cookies: owner.cookies,
      body: { executionId: "nope", title: "Invalid execution", idempotencyKey: "continue-invalid-execution" },
    }))).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "executionId", message: "executionId must be the id of a native child execution." },
    });
    expect((await json(`/api/threads/${childA.child.threadId}/continue-native-child`, {
      method: "POST",
      cookies: owner.cookies,
      body: { executionId: execution!.id, title: "", idempotencyKey: "continue-empty-title" },
    }))).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "title", message: "title is required." },
    });
    expect((await json(`/api/threads/${childA.child.threadId}/continue-native-child`, {
      method: "POST",
      cookies: owner.cookies,
      body: { executionId: execution!.id, title: "x".repeat(161), idempotencyKey: "continue-long-title" },
    }))).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "title", message: "title can be up to 160 characters." },
    });
    expect((await json(`/api/threads/${childA.child.threadId}/continue-native-child`, {
      method: "POST",
      cookies: owner.cookies,
      body: { executionId: execution!.id, title: "Missing key" },
    }))).toEqual({
      status: 400,
      body: {
        error: "invalid_body",
        field: "idempotencyKey",
        message: "Send an idempotencyKey field or Idempotency-Key header of 1 to 240 characters.",
      },
    });
    expect((await json(`/api/threads/${childA.child.threadId}/continue-native-child`, {
      method: "POST",
      cookies: owner.cookies,
      body: { executionId: rootExecution!.id, title: "Invalid root", idempotencyKey: "continue-root" },
    })).status).toBe(404);
    await db.insert(agentExecutions).values({
      orgId: owner.orgId,
      runId: childA.child.id,
      sourceKey: `native:${crypto.randomUUID()}`,
      mode: "native_child",
      provider: "mock-provider",
      nativeSessionId: "other-native-session",
      status: "completed",
    });
    await persistCanonicalEvents([
      {
        schemaVersion: CANONICAL_SCHEMA_VERSION,
        eventId: `${childA.child.id}:selected`,
        seq: 1,
        runId: childA.child.id,
        threadId: childA.child.threadId,
        ts: 1,
        identity: { provider: "mock-provider", nativeSessionId: execution!.nativeSessionId! },
        kind: "message.completed",
        messageId: "selected-message",
        text: "selected execution only",
      },
      {
        schemaVersion: CANONICAL_SCHEMA_VERSION,
        eventId: `${childA.child.id}:other`,
        seq: 2,
        runId: childA.child.id,
        threadId: childA.child.threadId,
        ts: 2,
        identity: { provider: "mock-provider", nativeSessionId: "other-native-session" },
        kind: "message.completed",
        messageId: "other-message",
        text: "must not leak from another execution",
      },
    ]);

    const previousGlobal = process.env.FLEET_GLOBAL_MAX_ACTIVE_SANDBOXES;
    const previousDepth = process.env.FLEET_ORG_MAX_QUEUE_DEPTH;
    process.env.FLEET_GLOBAL_MAX_ACTIVE_SANDBOXES = "0";
    try {
      // This family's earlier turns may still hold queue places. Nothing new starts
      // at 0 sandboxes, so once none is leased or running, the filler takes the last place.
      const { open } = await waitFor(async () => {
        const held = await countOrgOpenAdmissions(owner.orgId);
        return held === (await countOrgQueuedAdmissions(owner.orgId)) ? { open: held } : null;
      });
      const limit = open + 1;
      process.env.FLEET_ORG_MAX_QUEUE_DEPTH = String(limit);
      await json("/api/runs", {
        method: "POST",
        cookies: owner.cookies,
        headers: { "Idempotency-Key": uid("continue-queue-filler") },
        body: { prompt: "fill the queue", engine: "mock" },
      });
      const full = await json<{ error: string; retryable: boolean; limit: number }>(
        `/api/threads/${childA.child.threadId}/continue-native-child`,
        {
          method: "POST",
          cookies: owner.cookies,
          body: { executionId: execution!.id, title: "Queue refusal", idempotencyKey: "continue-full-queue" },
        },
      );
      expect(full).toEqual({
        status: 429,
        body: { error: "fleet_queue_full", retryable: true, limit },
      });
    } finally {
      if (previousGlobal === undefined) delete process.env.FLEET_GLOBAL_MAX_ACTIVE_SANDBOXES;
      else process.env.FLEET_GLOBAL_MAX_ACTIVE_SANDBOXES = previousGlobal;
      if (previousDepth === undefined) delete process.env.FLEET_ORG_MAX_QUEUE_DEPTH;
      else process.env.FLEET_ORG_MAX_QUEUE_DEPTH = previousDepth;
    }

    const admissionOperation = `continue-route:${crypto.randomUUID()}`;
    await setRunAdmission({
      open: false,
      operationId: admissionOperation,
      actor: "test",
      reason: "route test",
    });
    try {
      const closed = await json<{ error: string; retryable: boolean; message: string }>(
        `/api/threads/${childA.child.threadId}/continue-native-child`,
        {
          method: "POST",
          cookies: owner.cookies,
          body: { executionId: execution!.id, title: "Admission refusal", idempotencyKey: "continue-admission-closed" },
        },
      );
      expect(closed.status).toBe(503);
      expect(closed.body).toMatchObject({ error: "run_admission_closed", retryable: true });
    } finally {
      await setRunAdmission({
        open: true,
        operationId: admissionOperation,
        actor: "test",
        reason: "route test cleanup",
      });
    }

    const continued = await json<{
      thread_id: string;
      replayed: boolean;
      source_event_ref: string;
    }>(
      `/api/threads/${childA.child.threadId}/continue-native-child`,
      {
        method: "POST",
        cookies: owner.cookies,
        body: { executionId: execution!.id, title: "Continued native work", idempotencyKey: "continue-a" },
      },
    );
    expect(continued.status).toBe(201);
    expect(continued.body.replayed).toBe(false);
    expect(continued.body.source_event_ref).toContain(`/executions/${execution!.id}/canonical-events`);
    const continuedRun = await getRunForOrg(owner.orgId, continued.body.thread_id);
    expect(continuedRun?.prompt).toContain("selected execution only");
    expect(continuedRun?.prompt).not.toContain("must not leak from another execution");
    const continuedRelationship = await json<{ relationship: { kind: string; parent_thread_id: string } }>(
      `/api/threads/${continued.body.thread_id}/relationship`,
      { cookies: owner.cookies },
    );
    expect(continuedRelationship.body.relationship).toMatchObject({
      kind: "continued_from_native",
      parent_thread_id: childA.child.threadId,
    });

    // A member at the allowance is refused a new continuation with the figures, never a 500.
    const [ownerMember] = await db.select({ userId: member.userId }).from(member).where(eq(member.organizationId, owner.orgId));
    await db.insert(spendAccounts).values({ orgId: owner.orgId, userId: ownerMember!.userId, spentUsd: 50 })
      .onConflictDoUpdate({ target: [spendAccounts.orgId, spendAccounts.userId], set: { spentUsd: 50 } });
    try {
      const capped = await json<{ error?: string; message?: string }>(
        `/api/threads/${childA.child.threadId}/continue-native-child`,
        {
          method: "POST",
          cookies: owner.cookies,
          body: { executionId: execution!.id, title: "Continued at the cap", idempotencyKey: "continue-capped" },
        },
      );
      expect(capped.status).toBe(402);
      expect(capped.body.error).toBe("spend_allowance_exceeded");
      expect(capped.body.message).toContain("$50.00 of your $50.00");
    } finally {
      await db.delete(spendAccounts).where(and(eq(spendAccounts.orgId, owner.orgId), eq(spendAccounts.userId, ownerMember!.userId)));
    }
    await expect(db.transaction(async (tx) => {
      await tx.update(threadRelationships).set({ sourceExecutionId: rootExecution!.id }).where(and(
        eq(threadRelationships.orgId, owner.orgId),
        eq(threadRelationships.threadId, continued.body.thread_id),
      ));
      await tx.execute(sql`set constraints all immediate`);
    })).rejects.toThrow();

    const childFallback = await makeChild("Child fallback", "fallback");
    if (childFallback.status === "conflict") throw new Error("child fallback conflict");
    await db.update(runs).set({ summary: "durable child result without canonical transcript" })
      .where(eq(runs.id, childFallback.child.id));
    const artifact = await createArtifactRecord({
      orgId: owner.orgId,
      userId: parent.userId,
      runId: childFallback.child.id,
      threadId: childFallback.child.threadId,
      sourcePath: "/result/report.pdf",
      name: "report.pdf",
      contentType: "application/pdf",
      sizeBytes: 12,
      sha256: "a".repeat(64),
      storageKey: "test/report.pdf",
    });
    await db.insert(finishedWorkReceipts).values({
      orgId: owner.orgId,
      runId: childFallback.child.id,
      threadId: childFallback.child.threadId,
      kind: "repository_changed",
      authority: "github_publication",
      sourceKey: "github:test-fallback",
      metadata: {
        commitSha: "b".repeat(40),
        pullRequestUrl: "https://github.com/useagenthq/useagent/pull/42",
      },
    });
    const [fallbackExecution] = await db.insert(agentExecutions).values({
      orgId: owner.orgId,
      runId: childFallback.child.id,
      sourceKey: `native:${crypto.randomUUID()}`,
      mode: "native_child",
      provider: "mock-provider",
      nativeSessionId: `fallback-${crypto.randomUUID()}`,
      status: "completed",
    }).returning();
    const fallbackContinued = await json<{ thread_id: string }>(
      `/api/threads/${childFallback.child.threadId}/continue-native-child`,
      {
        method: "POST",
        cookies: owner.cookies,
        body: { executionId: fallbackExecution!.id, title: "Fallback context", idempotencyKey: "continue-fallback" },
      },
    );
    expect(fallbackContinued.status).toBe(201);
    const fallbackRun = await getRunForOrg(owner.orgId, fallbackContinued.body.thread_id);
    expect(fallbackRun?.prompt).toContain("durable child result without canonical transcript");
    expect(fallbackRun?.prompt).toContain(artifact.row.id);
    expect(fallbackRun?.prompt).toContain("b".repeat(40));
    expect(fallbackRun?.prompt).not.toContain("storageKey");

    const prompt = "same semantic follow-up";
    const forgedHandoffKey = `bot-handoff-followup:${parent.threadId}:bot-forged:bot-handoff:${root.body.id}:bot-forged`;
    const forged = await json<{ error: string }>(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": forgedHandoffKey },
      body: { text: "Forge a parent receipt" },
    });
    expect(forged).toEqual({
      status: 400,
      body: {
        error: "reserved_idempotency_key",
        message: "Idempotency keys that start with bot-handoff:, bot-handoff-followup: or cancel: are reserved. Use a different key.",
      },
    });
    expect(await db.select({ id: commands.id }).from(commands).where(and(
      eq(commands.orgId, owner.orgId),
      eq(commands.idempotencyKey, forgedHandoffKey),
    ))).toEqual([]);
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": "caller-provenance" },
      body: {
        text: "Forge server metadata",
        botHandoff: { sourceRunId: root.body.id },
      },
    })).toEqual({
      status: 400,
      body: {
        error: "invalid_body",
        field: "botHandoff",
        message: "Unknown field \"botHandoff\". Send only text, attachments and permission_mode.",
      },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("empty-unknown-field") },
      body: { "": "x", text: "hello" },
    })).toEqual({
      status: 400,
      body: {
        error: "invalid_body",
        field: "",
        message: "Unknown field \"\". Send only text, attachments and permission_mode.",
      },
    });
    const longUnknownField = "x".repeat(100);
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("long-unknown-field") },
      body: { [longUnknownField]: "x", text: "hello" },
    })).toEqual({
      status: 400,
      body: {
        error: "invalid_body",
        field: `${"x".repeat(64)}...`,
        message: `Unknown field \"${"x".repeat(64)}...\". Send only text, attachments and permission_mode.`,
      },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("empty-text") },
      body: { text: "" },
    })).toEqual({ status: 400, body: { error: "invalid_body", field: "text", message: "text is required." } });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("too-many-attachments") },
      body: { text: "Attach files", attachments: Array.from({ length: 11 }, () => crypto.randomUUID()) },
    })).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "attachments", message: "Send at most 10 attachments." },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("attachments-not-list") },
      body: { text: "Attach files", attachments: "x" },
    })).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "attachments", message: "attachments must be a list of upload ids." },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("attachment-not-uuid") },
      body: { text: "Attach files", attachments: ["not-a-uuid"] },
    })).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "attachments", message: "Each attachment must be an upload id." },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("bad-permission-mode") },
      body: { text: "Use a mode", permission_mode: "bogus" },
    })).toEqual({
      status: 400,
      body: {
        error: "invalid_body",
        field: "permission_mode",
        message: "permission_mode must be one of: read-only, approval-required, auto-accept-edits, safe-operations, auto, full-access.",
      },
    });
    expect(await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("array-body") },
      body: [],
    })).toEqual({
      status: 400,
      body: { error: "invalid_body", field: "body", message: "Send a JSON object." },
    });
    const ordinary = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": "ordinary-followup" },
      body: { prompt, parent_run_id: childA.child.id },
    });
    const childRoute = await json<{ id: string }>(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": "child-followup" },
      body: { text: prompt },
    });
    expect(ordinary.status).toBe(201);
    expect(childRoute.status).toBe(201);
    const [ordinaryRun, childRouteRun] = await Promise.all([
      getRunForOrg(owner.orgId, ordinary.body.id),
      getRunForOrg(owner.orgId, childRoute.body.id),
    ]);
    expect(ordinaryRun && childRouteRun).toBeTruthy();
    expect({
      engine: ordinaryRun!.engine,
      model: ordinaryRun!.model,
      repos: ordinaryRun!.repos,
      resources: ordinaryRun!.resolvedResources,
      memory: ordinaryRun!.memoryScope,
      skill: [ordinaryRun!.skillId, ordinaryRun!.skillVersion, ordinaryRun!.skillContentHash],
      origin: ordinaryRun!.origin,
    }).toEqual({
      engine: childRouteRun!.engine,
      model: childRouteRun!.model,
      repos: childRouteRun!.repos,
      resources: childRouteRun!.resolvedResources,
      memory: childRouteRun!.memoryScope,
      skill: [childRouteRun!.skillId, childRouteRun!.skillVersion, childRouteRun!.skillContentHash],
      origin: childRouteRun!.origin,
    });

    const replay = await json<{ id: string }>(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": "child-followup" },
      body: { text: prompt },
    });
    expect(replay).toEqual({ status: 200, body: { id: childRoute.body.id } });
    expect((await json(`/api/threads/${childB.child.threadId}/messages`, {
      method: "POST",
      cookies: stranger.cookies,
      headers: { "Idempotency-Key": "foreign" },
      body: { text: "foreign" },
    })).status).toBe(404);
  });

  test("never exposes or creates a public relationship for an internal root", async () => {
    const owner = await createOrgSession("thread-family-internal-boundary");
    const internalId = crypto.randomUUID();
    await db.insert(runs).values({
      id: internalId,
      orgId: owner.orgId,
      prompt: "private canary",
      model: "mock",
      engine: "mock",
      status: "completed",
      threadId: internalId,
      origin: "internal:canary",
    });
    await expect((async () => {
      await db.insert(threadRelationships).values({
        orgId: owner.orgId,
        threadId: internalId,
        parentThreadId: null,
        familyThreadId: internalId,
        kind: "root",
        title: "private canary",
        sourceRunId: internalId,
        sourceExecutionId: null,
      }).returning();
    })()).rejects.toThrow();
    expect((await json(`/api/threads/${internalId}/relationship`, { cookies: owner.cookies })).status).toBe(404);
    expect((await json(`/api/threads/${internalId}/children`, { cookies: owner.cookies })).status).toBe(404);
  });

  test("switched off, thread relationships and product child threads are hidden for every org", async () => {
    const owner = await createOrgSession("thread-switch-off");
    const root = await json<{ id: string }>("/api/runs", {
      method: "POST",
      cookies: owner.cookies,
      headers: { "Idempotency-Key": uid("switch-root") },
      body: { prompt: "Switch root", engine: "mock" },
    });
    const run = await getRunForOrg(owner.orgId, root.body.id);
    if (!run) throw new Error("switch root missing");
    process.env.THREAD_RELATIONSHIPS_WRITE = "off";
    process.env.PRODUCT_CHILD_THREADS = "off";
    try {
      expect((await json(`/api/threads/${run.threadId}/relationship`, { cookies: owner.cookies })).status).toBe(404);
      expect((await json(`/api/threads/${run.threadId}/children`, { cookies: owner.cookies })).status).toBe(404);
      expect((await json(`/api/threads/${run.threadId}/messages`, {
        method: "POST",
        cookies: owner.cookies,
        headers: { "Idempotency-Key": "switch-off-followup" },
        body: { text: "Switched off follow-up" },
      })).status).toBe(404);
    } finally {
      process.env.THREAD_RELATIONSHIPS_WRITE = "on";
      process.env.PRODUCT_CHILD_THREADS = "on";
    }
  });
});
