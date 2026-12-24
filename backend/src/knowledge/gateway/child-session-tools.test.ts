import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, isNotNull, isNull, like } from "drizzle-orm";
import "../../index";
import { commands, providerEvents, runs } from "../../db/schema";
import { db } from "../../db/client";
import { createRun, setRunStatus } from "../../runs/repo";
import { recordProviderEvent } from "../../runs/provider-events";
import { createGatewayApp } from "../../gateway-app";
import { advertisedGatewayToolDescriptors, executeRegisteredGatewayTool } from "./operation-registry";
import {
  CHILD_SESSION_TOOLS,
  executeChildSessionTool,
} from "./child-session-tools";
import { mintToolToken, type ToolTokenClaims } from "./token";
import { ensureMember } from "../../../test/members";

const touchedOrgs = new Set<string>();

const ENV_KEYS = [
  "USEAGENT_DEV_MODE",
  "ENABLED_ENGINES",
  "ENGINE_READINESS_CODEX",
  "ENGINE_READINESS_OPENCODE",
  "PROVIDER_HEALTH_OPENAI",
  "PROVIDER_HEALTH_OPENROUTER",
  "PRODUCT_CHILD_THREADS",
  "GATEWAY_DATABASE_URL",
  "USEAGENT_API_ORIGIN",
] as const;

let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> =
  {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.USEAGENT_DEV_MODE = "true";
  process.env.ENABLED_ENGINES = "opencode,codex";
  process.env.ENGINE_READINESS_CODEX = "ready";
  process.env.ENGINE_READINESS_OPENCODE = "ready";
  process.env.PRODUCT_CHILD_THREADS = "off";
  process.env.PROVIDER_HEALTH_OPENAI = "ready";
  process.env.PROVIDER_HEALTH_OPENROUTER = "ready";
});

afterEach(async () => {
  for (const orgId of touchedOrgs) {
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.orgId, orgId));
    const runIds = rows.map((row) => row.id);
    for (const runId of runIds) {
      await db.delete(providerEvents).where(eq(providerEvents.runId, runId));
    }
    await db.delete(commands).where(eq(commands.orgId, orgId));
    await db
      .delete(runs)
      .where(and(eq(runs.orgId, orgId), isNotNull(runs.parentRunId)));
    await db
      .delete(runs)
      .where(and(eq(runs.orgId, orgId), isNull(runs.parentRunId)));
  }
  touchedOrgs.clear();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(
  engine: "opencode" | "claude" | "codex" = "opencode",
): Promise<ToolTokenClaims> {
  const orgId = `org-child-session-${crypto.randomUUID()}`;
  const runId = crypto.randomUUID();
  touchedOrgs.add(orgId);
  await ensureMember(orgId, "user-1");
  await createRun({
    id: runId,
    prompt: "coordinate child work",
    model:
      engine === "opencode"
        ? "openai/gpt-5.6-luna"
        : engine === "codex"
          ? "gpt-5.6-luna"
          : "claude-opus-5",
    engine,
    orgId,
    userId: "user-1",
    parentRunId: null,
    threadId: runId,
    // These gateway-contract tests exercise child lifecycle, not GitHub access.
    // Keep the parent bare so they do not depend on an external tenant binding.
    repos: [],
    memoryScope: "org",
  });
  await setRunStatus(runId, "running");
  return {
    orgId,
    userId: "user-1",
    threadId: runId,
    runId,
    scope: "run",
    exp: Date.now() + 60_000,
  };
}

function childId(
  result: Awaited<ReturnType<typeof executeChildSessionTool>>,
): string {
  const child = result.structuredContent?.child as { id?: string } | undefined;
  if (!child?.id) throw new Error("child id missing from result");
  return child.id;
}

describe("child session gateway tools", () => {
  test("batch advertisement is rollout honest", () => {
    const names = () => advertisedGatewayToolDescriptors({ childSessions: true, slack: false }).map((tool) => tool.name);
    expect(names()).not.toContain("child_session_create_many");
    process.env.PRODUCT_CHILD_THREADS = "on";
    expect(names()).toContain("child_session_create_many");
  });
  test("schemas never accept caller-supplied org or user identity", () => {
    const schemas = CHILD_SESSION_TOOLS.map((tool) => tool.inputSchema);
    expect(JSON.stringify(schemas)).not.toContain("orgId");
    expect(JSON.stringify(schemas)).not.toContain("userId");
    expect(JSON.stringify(schemas)).not.toContain("actorId");
  });

  test("batch errors identify the child index and field", async () => {
    process.env.PRODUCT_CHILD_THREADS = "on";
    const claims = await fixture();
    const missingTitle = await executeChildSessionTool(
      claims,
      "child_session_create_many",
      {
        idempotencyKey: "invalid-title",
        children: [
          { title: "ok", prompt: "p" },
          { prompt: "p" },
        ],
      },
    );
    expect(missingTitle.isError).toBe(true);
    expect(missingTitle.content[0]?.text).toBe("children[1].title is required.");

    const unknownEngine = await executeChildSessionTool(
      claims,
      "child_session_create_many",
      {
        idempotencyKey: "invalid-engine",
        children: [{ title: "title", prompt: "p", engine: "unknown" }],
      },
    );
    expect(unknownEngine.isError).toBe(true);
    expect(unknownEngine.content[0]?.text).toBe(
      "children[0].engine must be one of: mock, opencode, claude, codex, pi, chat, daytona, claude-sdk.",
    );
  });

  test("advertisement follows live child-session capability and readiness", async () => {
    const app = createGatewayApp();
    const enabledClaims = await fixture();
    const enabledToken = mintToolToken(enabledClaims, 60_000);
    const enabled = await app.request("/api/mcp/knowledge", {
      method: "POST",
      headers: {
        authorization: `Bearer ${enabledToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const enabledBody = (await enabled.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(enabledBody.result.tools.map((tool) => tool.name)).toContain(
      "child_session_create",
    );

    // Gateway child sessions are engine-independent: a plain ACP codex run (no
    // runtime thread session id) is granted the tools too.
    const acpCodexClaims = await fixture("codex");
    const acpCodexToken = mintToolToken(acpCodexClaims, 60_000);
    const acpCodex = await app.request("/api/mcp/knowledge", {
      method: "POST",
      headers: {
        authorization: `Bearer ${acpCodexToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const acpCodexBody = (await acpCodex.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(acpCodexBody.result.tools.map((tool) => tool.name)).toContain(
      "child_session_create",
    );

    // The restricted standalone gateway delegates child operations to the
    // primary API, which owns the authoritative engine-readiness check. It must
    // not hide child tools merely because provider readiness is intentionally
    // absent from the gateway environment.
    process.env.GATEWAY_DATABASE_URL = "postgres://restricted";
    process.env.USEAGENT_API_ORIGIN = "http://127.0.0.1:3201";
    process.env.PRODUCT_CHILD_THREADS = "on";
    delete process.env.ENGINE_READINESS_CODEX;
    const restrictedGateway = await app.request("/api/mcp/knowledge", {
      method: "POST",
      headers: {
        authorization: `Bearer ${acpCodexToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    const restrictedGatewayBody = (await restrictedGateway.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(restrictedGatewayBody.result.tools.map((tool) => tool.name)).toContain(
      "child_session_create_many",
    );
    delete process.env.GATEWAY_DATABASE_URL;
    delete process.env.USEAGENT_API_ORIGIN;
    process.env.PRODUCT_CHILD_THREADS = "off";

    // claude is NOT dispatch-ready in this env (absent from ENABLED_ENGINES), so
    // readiness - not engine capability - withholds the tools.
    const disabledClaims = await fixture("claude");
    const disabledToken = mintToolToken(disabledClaims, 60_000);
    const disabled = await app.request("/api/mcp/knowledge", {
      method: "POST",
      headers: {
        authorization: `Bearer ${disabledToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const disabledBody = (await disabled.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(disabledBody.result.tools.map((tool) => tool.name)).not.toContain(
      "child_session_create",
    );
  });

  test("create is idempotent and derives child identity from the live run", async () => {
    const claims = await fixture();
    const created = await executeChildSessionTool(
      claims,
      "child_session_create",
      {
        idempotencyKey: "fanout-a",
        prompt: "Inspect the provider-neutral event path.",
        orgId: "evil-org",
        userId: "evil-user",
      },
    );
    const firstId = childId(created);
    expect(created.isError).toBeUndefined();
    expect(created.structuredContent?.status).toBe("created");

    const replayed = await executeChildSessionTool(
      claims,
      "child_session_create",
      {
        idempotencyKey: "fanout-a",
        prompt: "Inspect the provider-neutral event path.",
      },
    );
    expect(replayed.structuredContent?.status).toBe("replayed");
    expect(childId(replayed)).toBe(firstId);

    const [child] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, firstId))
      .limit(1);
    expect(child?.orgId).toBe(claims.orgId);
    expect(child?.userId).toBe(claims.userId);
    expect(child?.threadId).toBe(claims.threadId);
    expect(child?.parentRunId).toBe(claims.runId);
    expect(child?.engine).toBe("opencode");
    expect(child?.model).toBe("openai/gpt-5.6-luna");

    const childCommands = await db
      .select()
      .from(commands)
      .where(
        and(
          eq(commands.orgId, claims.orgId),
          like(commands.idempotencyKey, `child-session:${claims.threadId}:%`),
        ),
      );
    expect(childCommands).toHaveLength(1);
  });

  test("list, events, and gather are bounded durable projections", async () => {
    const claims = await fixture();
    const first = await executeChildSessionTool(
      claims,
      "child_session_create",
      {
        idempotencyKey: "one",
        prompt: "Summarize native events.",
      },
    );
    const second = await executeChildSessionTool(
      claims,
      "child_session_create",
      {
        idempotencyKey: "two",
        prompt: "Check gather output.",
      },
    );
    const firstId = childId(first);
    const secondId = childId(second);

    await recordProviderEvent({
      id: `${firstId}:evt:1`,
      runId: firstId,
      threadId: claims.threadId,
      provider: "opencode",
      eventType: "child.started",
      nativeSessionId: "child-native-1",
      nativeParentSessionId: "parent-native",
      payload: { message: "started" },
    });
    await recordProviderEvent({
      id: `${firstId}:evt:2`,
      runId: firstId,
      threadId: claims.threadId,
      provider: "opencode",
      eventType: "child.completed",
      nativeSessionId: "child-native-1",
      nativeParentSessionId: "parent-native",
      payload: { message: "done" },
    });

    const listed = await executeChildSessionTool(claims, "child_session_list", {
      limit: 1,
    });
    const listedChildren = listed.structuredContent?.children as Array<{
      id: string;
      eventRef: string;
    }>;
    expect(listedChildren).toHaveLength(1);
    const listedChild = listedChildren[0]!;
    expect([firstId, secondId]).toContain(listedChild.id);
    expect(listedChild.eventRef).toContain("useagent://runs/");

    const events = await executeChildSessionTool(
      claims,
      "child_session_events",
      {
        childRunId: firstId,
        cursor: -1,
        limit: 1,
      },
    );
    const eventRows = events.structuredContent?.events as Array<{
      eventId: string;
    }>;
    expect(eventRows).toHaveLength(1);
    expect(events.structuredContent?.nextCursor).toBe(0);
    expect(events.structuredContent?.eventRef).toBe(
      `useagent://runs/${firstId}/native-events`,
    );
    expect(events.content[0]?.text).toContain(`Child run: ${firstId}`);
    expect(events.content[0]?.text).toContain("Returned: 1; shown: 1; more: true; cursor: 0;");
    expect(events.content[0]?.text).toContain(
      'seq=0 provider=opencode event_type=child.started payload={"message":"started"} payload_truncated=false',
    );

    const gathered = await executeChildSessionTool(
      claims,
      "child_session_gather",
      { limit: 10 },
    );
    const gatheredChildren = gathered.structuredContent?.children as Array<{
      id: string;
      eventCount: number;
      latestEventTypes: string[];
      eventRef: string;
    }>;
    const firstGather = gatheredChildren.find((child) => child.id === firstId);
    expect(firstGather?.eventCount).toBe(2);
    expect(firstGather?.latestEventTypes).toEqual([
      "child.completed",
      "child.started",
    ]);
    expect(firstGather?.eventRef).toBe(
      `useagent://runs/${firstId}/native-events`,
    );
  });

  test("event text is stable, self-contained, and bounded to 20 lines", async () => {
    const claims = await fixture();
    const created = await executeChildSessionTool(
      claims,
      "child_session_create",
      { idempotencyKey: "text-portability", prompt: "Inspect bounded text." },
    );
    const runId = childId(created);

    for (let index = 0; index < 25; index += 1) {
      await recordProviderEvent({
        id: `${runId}:portable:${index}`,
        runId,
        threadId: claims.threadId,
        provider: "opencode",
        eventType: `portable.${index}`,
        nativeSessionId: "child-native-portable",
        nativeParentSessionId: "parent-native",
        payload:
          index === 0
            ? { z: "x".repeat(400), a: { y: 2, x: 1 } }
            : { index },
      });
    }

    const result = await executeChildSessionTool(
      claims,
      "child_session_events",
      { childRunId: runId, cursor: -1, limit: 50 },
    );
    const text = result.content[0]?.text ?? "";
    const eventLines = text.split("\n").filter((line) => line.startsWith("seq="));

    expect(text).toContain(`Child run: ${runId}`);
    expect(text).toContain("Returned: 25; shown: 20; more: true; cursor: 19;");
    expect(text).toContain(`ref: useagent://runs/${runId}/native-events`);
    expect(eventLines).toHaveLength(20);
    const payload = eventLines[0]!.match(/ payload=(.*) payload_truncated=/)?.[1];
    expect(payload?.length).toBeLessThanOrEqual(320);
    expect(JSON.parse(payload ?? "")).toMatchObject({
      preview: expect.stringContaining('{"a":{"x":1,"y":2},"z":"'),
      truncated: true,
    });
    expect(eventLines[0]).toContain("payload_truncated=true");
    expect(text).not.toContain("event_type=portable.20 ");
    expect((result.structuredContent?.events as unknown[])).toHaveLength(25);
  });

  test("an exact event page has no false-positive continuation cursor", async () => {
    const claims = await fixture();
    const created = await executeChildSessionTool(
      claims,
      "child_session_create",
      { idempotencyKey: "exact-page", prompt: "Inspect exact pagination." },
    );
    const runId = childId(created);

    for (let index = 0; index < 20; index += 1) {
      await recordProviderEvent({
        id: `${runId}:exact:${index}`,
        runId,
        threadId: claims.threadId,
        provider: "opencode",
        eventType: `exact.${index}`,
        nativeSessionId: "child-native-exact",
        nativeParentSessionId: "parent-native",
        payload: { index },
      });
    }

    const result = await executeChildSessionTool(
      claims,
      "child_session_events",
      { childRunId: runId, cursor: -1, limit: 20 },
    );

    expect(result.structuredContent?.nextCursor).toBeNull();
    expect(result.content[0]?.text).toContain(
      "Returned: 20; shown: 20; more: false; cursor: end;",
    );
  });

  test("registered execution refuses disabled current runs even if called directly", async () => {
    const claims = await fixture("claude");
    const execution = await executeRegisteredGatewayTool(
      claims,
      "child_session_list",
      {},
    );
    expect(execution.matched).toBe(true);
    if (!execution.matched) throw new Error("expected registered tool match");
    expect((execution.result as { isError?: boolean }).isError).toBe(true);
  });
});
