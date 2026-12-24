import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import "../index"; // side-effect: run committed migrations before DB assertions
import { db } from "../db/client";
import { commands, runs } from "../db/schema";
import { acceptRunCancel } from "../commands/cancel";
import { resolveAuthorizedToolRun } from "../knowledge/gateway/run-authorization";
import { recordTurnTimeLimit } from "../runs/turn-liveness";
import { createProviderGatewayRoutes, type ProviderRouteDeps } from "./routes";
import { findActiveThreadGatewayRun, findRunningGatewayRun } from "./run-authorization";
import { ensureMember } from "../../test/members";

const ids: string[] = [];

afterEach(async () => {
  for (const id of ids.splice(0)) {
    await db.delete(commands).where(eq(commands.runId, id));
    await db.delete(runs).where(eq(runs.id, id));
  }
});

describe("provider gateway run authorization", () => {
  test("a capability resolves its exact run, never the newest turn in a thread", async () => {
    const threadId = `thread-${crypto.randomUUID()}`;
    const orgId = `org-${crypto.randomUUID()}`;
    const oldRunId = `run-${crypto.randomUUID()}`;
    const newRunId = `run-${crypto.randomUUID()}`;
    ids.push(oldRunId, newRunId);
    await ensureMember(orgId, "user-a");
    await db.insert(runs).values([
      {
        id: oldRunId,
        orgId,
        userId: "user-a",
        prompt: "old",
        model: "gpt-5",
        engine: "codex",
        status: "running",
        threadId,
      },
      {
        id: newRunId,
        orgId,
        userId: "user-a",
        prompt: "new",
        model: "gpt-5",
        engine: "codex",
        status: "running",
        threadId,
      },
    ]);

    const resolved = await findRunningGatewayRun({
      runId: oldRunId,
      orgId,
      threadId,
      engine: "codex",
    });
    expect(resolved?.id).toBe(oldRunId);

    await db.update(runs).set({ status: "completed" }).where(eq(runs.id, oldRunId));
    expect(
      await findRunningGatewayRun({ runId: oldRunId, orgId, threadId, engine: "codex" }),
    ).toBeNull();
  });

  test("thread resolution: exactly one live run resolves; two (invariant breach) fails closed", async () => {
    const threadId = `thread-${crypto.randomUUID()}`;
    const orgId = `org-${crypto.randomUUID()}`;
    const first = `run-${crypto.randomUUID()}`;
    const second = `run-${crypto.randomUUID()}`;
    ids.push(first, second);
    await ensureMember(orgId, "user-a");
    const row = (id: string, status: "running" | "queued") => ({
      id,
      orgId,
      userId: "user-a",
      prompt: "p",
      model: "gpt-5",
      engine: "codex" as const,
      status,
      threadId,
    });
    await db.insert(runs).values([row(first, "running"), row(second, "queued")]);

    // One live run: resolves to it.
    const resolved = await findActiveThreadGatewayRun({ orgId, threadId, engine: "codex" });
    expect(resolved?.id).toBe(first);

    // Two live runs (the one-live-run-per-thread invariant breached): ambiguity
    // must fail closed rather than pick one.
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, second));
    expect(await findActiveThreadGatewayRun({ orgId, threadId, engine: "codex" })).toBeNull();

    // No live run: inert.
    await db.update(runs).set({ status: "completed" }).where(eq(runs.threadId, threadId));
    expect(await findActiveThreadGatewayRun({ orgId, threadId, engine: "codex" })).toBeNull();

    // Wrong engine: inert (a claude token cannot spend a codex thread's turn).
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, first));
    await db.update(runs).set({ status: "completed" }).where(eq(runs.id, second));
    expect(await findActiveThreadGatewayRun({ orgId, threadId, engine: "claude" })).toBeNull();
  });
});

describe("a turn whose end is recorded is served nothing new, while its row still reads running", () => {
  const runningTurn = async () => {
    const id = `run-${crypto.randomUUID()}`;
    const orgId = `org-${crypto.randomUUID()}`;
    const threadId = `thread-${crypto.randomUUID()}`;
    ids.push(id);
    await ensureMember(orgId, "user-a");
    await db.insert(runs).values({ id, orgId, userId: "user-a", prompt: "p", model: "openai/gpt-5.6-luna", engine: "opencode", status: "running", threadId });
    const stop = () => acceptRunCancel({ orgId, actorId: "user-a", runId: id });
    /** One model call of the turn through the gateway's routes and the real run lookups. */
    const call = (scope: "run" | "thread", deps: ProviderRouteDeps) => createProviderGatewayRoutes({
      verifyToken: () => ({ orgId, userId: "user-a", threadId, issuedRunId: id, engine: "opencode", provider: "openai", scope, exp: Date.now() + 60_000 }),
      resolveCredential: async () => ({ value: "member-key-123456", source: "backend_env" }),
      beginAudit: async () => undefined,
      finishAudit: async () => undefined,
      ...deps,
    }).request("/openai/v1/responses", { method: "POST", body: JSON.stringify({ model: "openai/gpt-5.6-luna", stream: true, input: "hi" }) });
    return { id, orgId, threadId, stop, call };
  };

  for (const end of ["a Stop", "a time limit"] as const) {
    test(`${end} ends it for the model and the tool lookups of both scopes`, async () => {
      const { id, orgId, threadId, stop } = await runningTurn();
      const claims = { orgId, userId: "user-a", threadId, runId: id, exp: Date.now() + 60_000 };
      const lookups = async () => (await Promise.all([
        findRunningGatewayRun({ runId: id, orgId, threadId, engine: "opencode" }),
        findActiveThreadGatewayRun({ orgId, threadId, engine: "opencode" }),
        resolveAuthorizedToolRun({ ...claims, scope: "run" }),
        resolveAuthorizedToolRun({ ...claims, scope: "thread" }),
      ])).map((run) => run?.id ?? null);
      expect(await lookups()).toEqual([id, id, id, id]);
      if (end === "a Stop") expect((await stop()).status).toBe("accepted");
      else await recordTurnTimeLimit(id);
      const [row] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id));
      expect(row?.status).toBe("running");
      expect(await lookups()).toEqual([null, null, null, null]);
    });
  }

  test("a Stop recorded after the call was let in, before it is sent: nothing is sent", async () => {
    for (const scope of ["run", "thread"] as const) {
      const { stop, call } = await runningTurn();
      let sent = 0;
      const audited: unknown[] = [];
      const answer = await call(scope, {
        beginAudit: async () => void (await stop()),
        fetchUpstream: async () => { sent += 1; return new Response("{}"); },
        finishAudit: async ({ outcome }) => void audited.push(outcome),
      });
      expect(answer.status).toBe(403);
      expect(await answer.json()).toEqual({ error: "forbidden" });
      expect(sent).toBe(0);
      expect(audited).toEqual(["failed"]);
    }
  });

  test("a Stop recorded while a failed call waits to be sent again: it is not sent again", async () => {
    const { stop, call } = await runningTurn();
    let sent = 0;
    const answer = await call("run", {
      fetchUpstream: async () => {
        sent += 1;
        await stop();
        return new Response("busy", { status: 503, headers: { "retry-after-ms": "1" } });
      },
    });
    expect(answer.status).toBe(403);
    expect(sent).toBe(1);
  });

  test("a lookup that fails sends nothing", async () => {
    const { id, orgId, threadId, call } = await runningTurn();
    const run = { id, orgId, userId: "user-a", threadId, engine: "opencode", model: "openai/gpt-5.6-luna", status: "running" } as const;
    let lookups = 0;
    let sent = 0;
    const answer = await call("run", {
      findRunningRun: async () => {
        lookups += 1;
        if (lookups === 1) return run;
        throw new Error("database unavailable");
      },
      fetchUpstream: async () => { sent += 1; return new Response("{}"); },
    });
    expect(answer.status).toBe(502);
    expect(sent).toBe(0);
  });

  test("a call already answering when the Stop is recorded streams to its end", async () => {
    const { stop, call } = await runningTurn();
    const settled = Promise.withResolvers<unknown>();
    let answering!: ReadableStreamDefaultController<Uint8Array>;
    const answer = await call("run", {
      fetchUpstream: async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (answering = controller) }), { headers: { "content-type": "text/event-stream" } }),
      finishAudit: async ({ outcome, upstreamStatus }) => settled.resolve({ outcome, upstreamStatus }),
    });
    answering.enqueue(new TextEncoder().encode("data: before\n\n"));
    await stop();
    answering.enqueue(new TextEncoder().encode("data: after\n\n"));
    answering.close();
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("data: before\n\ndata: after\n\n");
    expect(await settled.promise).toEqual({ outcome: "responded", upstreamStatus: 200 });
  });

  test("a time limit is recorded however long another write holds the run's row", async () => {
    const { id, orgId, threadId } = await runningTurn();
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, id)).for("update");
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const recorded = recordTurnTimeLimit(id);
    // Past the five seconds that a lock wait is cut short at elsewhere.
    setTimeout(release.resolve, 5_500);
    await Promise.all([holder, recorded]);
    expect(await findRunningGatewayRun({ runId: id, orgId, threadId, engine: "opencode" })).toBeNull();
  }, 20_000);

  test("a turn past both its time limits has one record", async () => {
    const { id } = await runningTurn();
    await recordTurnTimeLimit(id);
    await recordTurnTimeLimit(id);
    expect(await db.select({ kind: commands.kind }).from(commands).where(eq(commands.runId, id))).toEqual([{ kind: "run.time_limit" }]);
  });

  test("a time limit that fires once the turn has settled records nothing", async () => {
    const { id } = await runningTurn();
    await db.update(runs).set({ status: "completed" }).where(eq(runs.id, id));
    await recordTurnTimeLimit(id);
    expect(await db.select().from(commands).where(eq(commands.runId, id))).toEqual([]);
  });
});

describe("tool-gateway thread-scope user binding", () => {
  test("a thread capability cannot cross into a later run owned by another user", async () => {
    const { resolveToolRunIdentity } = await import("../knowledge/gateway/run-authorization");
    const threadId = `thread-${crypto.randomUUID()}`;
    const orgId = `org-${crypto.randomUUID()}`;
    const mintRun = `run-${crypto.randomUUID()}`;
    const laterRun = `run-${crypto.randomUUID()}`;
    ids.push(mintRun, laterRun);
    await db.insert(runs).values([
      { id: mintRun, orgId, userId: "user-a", prompt: "p", model: "m", engine: "opencode", status: "completed", threadId },
      { id: laterRun, orgId, userId: "user-b", prompt: "p", model: "m", engine: "opencode", status: "running", threadId },
    ]);
    const claims = {
      orgId,
      userId: "user-a",
      threadId,
      runId: mintRun,
      scope: "thread" as const,
      exp: Date.now() + 60_000,
    };
    expect(await resolveToolRunIdentity(claims)).toBeNull();

    // Run scope is untouched: the minted run is settled, so it stays inert even
    // though the thread is busy.
    expect(await resolveToolRunIdentity({ ...claims, scope: "run" })).toBeNull();
  });
});
