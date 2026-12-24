import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { acceptRunCommand } from "../src/commands";
import { db } from "../src/db/client";
import { runs, schedules } from "../src/db/schema";
import { acceptFleetBatch } from "../src/fleet/batch-service";
import { acceptProductChildBatch } from "../src/runs/child-thread-batch-service";
import { defaultModelForEngine } from "../src/runs/model-policy";
import { executeAutomationToolLocal } from "../src/knowledge/gateway/automation-tools";
import { listEnabledSchedules, type ApiSchedule } from "../src/schedules/repo";
import { tick } from "../src/schedules/scheduler";
import { ENDINGS, membershipGone, people, type Turn } from "./former-member";
import { json, uid, userIdOf } from "./helpers";
import { ensureMember } from "./members";

// Nothing new starts for a person who is no longer in the workspace, whoever
// asks for them: a caller that names them as the actor, or a schedule of theirs.

const engine = "mock" as const;
const model = defaultModelForEngine(engine);

/** What a door answers: the status of what it accepted, or its refusal's code. */
async function answer(accepted: Promise<{ readonly status: string } | { readonly created: boolean }>): Promise<string> {
  try {
    const outcome = await accepted;
    return "status" in outcome ? outcome.status : outcome.created ? "created" : "replayed";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

/** One turn: from a page, Slack, an automation, a bot or an agent. */
function turn(orgId: string, actorId: string | null, idempotencyKey: string | null = null): Promise<string> {
  const id = uid("run-former-door");
  return answer(acceptRunCommand({
    idempotencyKey, orgId, actorId,
    run: {
      id, threadId: id, prompt: "Carry on.", model, engine, parentRunId: null, repos: [], memoryScope: "org",
      skillId: null, skillVersion: null, skillContentHash: null, commandName: null, commandProvider: null, commandSessionId: null, commandCatalogRevision: null,
    },
  }));
}

/** Several tasks at once. */
const batch = ({ orgId, userId }: Turn): Promise<string> => answer(acceptFleetBatch({
  orgId, actorId: userId, idempotencyKey: uid("former-batch"), requestFingerprint: "a".repeat(64),
  tasks: [{ input: { prompt: "Carry on.", engine, model, repos: [] }, engine, model, repos: [], resources: [] }],
}));

/** Parts a running turn hands to threads of their own. */
const parts = ({ id, orgId, userId }: Turn): Promise<string> => answer(acceptProductChildBatch({
  orgId, actorId: userId, parentRunId: id, parentThreadId: id, idempotencyKey: uid("former-parts"), children: [{ title: "A part", prompt: "Carry on.", engine, model }],
}));

describe("a person who is no longer in the workspace", () => {
  test("starts no turn there by any door, and one accepted before is still answered as accepted; elsewhere and invited again they start one", async () => {
    const all = await people("former-door");
    const { here, elsewhere, userId } = all;
    const doors = async (at: Turn) => ({ turn: await turn(at.orgId, userId), batch: await batch(at), parts: await parts(at) });
    const open = { turn: "created", batch: "created", parts: "created" };
    const key = uid("former-door-key");
    expect(await turn(here.orgId, userId, key)).toBe("created");

    await membershipGone(all);
    expect(await doors(here)).toEqual({ turn: "not_a_member", batch: "not_a_member", parts: "not_a_member" });
    expect(await turn(here.orgId, userId, key)).toBe("replayed");
    expect(await turn(here.orgId, null)).toBe("created");
    expect(await doors(elsewhere)).toEqual(open);

    await ensureMember(here.orgId, userId);
    expect(await doors(here)).toEqual(open);
  });

  test("their automation and their bot's routine stay switched on, start nothing and say why; invited again, they run", async () => {
    const all = await people("former-schedule");
    const { owner, person, here, userId } = all;
    const what = { name: "Digest", cron: "0 9 * * *", timezone: "UTC", prompt: `Summarise the day ${uid("former")}.` };
    const created = await json<ApiSchedule>("/api/schedules", { method: "POST", cookies: person.cookies, body: { ...what, engine } });
    const switchedOn = await json(`/api/schedules/${created.body.id}`, { method: "PATCH", cookies: person.cookies, body: { enabled: true } });
    const bot = await json<{ bot: { id: string } }>("/api/bots", { method: "POST", cookies: person.cookies, body: { name: "Reporter", title: "Analyst", rules: "Be brief.", engine } });
    const routine = await json(`/api/bots/${bot.body.bot.id}/routines`, { method: "POST", cookies: person.cookies, body: what });
    expect([created.status, switchedOn.status, bot.status, routine.status]).toEqual([201, 200, 201, 201]);

    const fired = async () => (await db.select({ userId: runs.userId }).from(runs).where(and(eq(runs.orgId, here.orgId), eq(runs.prompt, what.prompt)))).map((run) => run.userId);
    /** Both as a teammate's pages show them. */
    const seen = async () => ({
      automations: (await json<{ automations: ApiSchedule[] }>("/api/automations", { cookies: owner.cookies })).body.automations
        .map(({ enabled, next_due_at, last_result }) => ({ enabled, due: next_due_at !== null, last_result })),
      routines: (await json<{ routines: { enabled: boolean; nextDueAt: string | null; lastResult: string | null }[] }>(`/api/bots/${bot.body.bot.id}/routines`, { cookies: owner.cookies })).body.routines
        .map(({ enabled, nextDueAt, lastResult }) => ({ enabled, due: nextDueAt !== null, last_result: lastResult })),
    });
    const due = async () => (await listEnabledSchedules()).filter(({ orgId }) => orgId === here.orgId).length;
    /** What an agent of a teammate's reads. */
    const claims = { orgId: here.orgId, userId: await userIdOf(owner), threadId: here.id, runId: here.id };
    const read = async (tool: string, args = {}) => (await executeAutomationToolLocal(claims, tool, args)).content.map(({ text }) => text).join();
    const both = (state: { due: boolean; last_result: string | null }) => ({
      automations: [{ enabled: true, ...state }, { enabled: true, ...state }], routines: [{ enabled: true, ...state }],
    });
    await tick(new Date("2031-03-04T09:00:20Z"));
    expect(await fired()).toEqual([userId, userId]);
    const before = await seen();
    expect(await due()).toBe(2);

    expect((await ENDINGS.removed(all)).status).toBe(200);
    await tick(new Date("2031-03-05T09:00:20Z"));
    expect(await fired()).toEqual([userId, userId]);
    expect(before).toEqual(both({ due: true, last_result: null }));
    const why = "Its owner is no longer a member of this workspace, so it does not run.";
    expect(await seen()).toEqual(both({ due: false, last_result: why }));
    expect(await due()).toBe(0);
    expect((await read("automation_list")).split("\n").map((line) => line.endsWith(` Digest. ${why}`))).toEqual([true, true]);
    expect(await read("automation_get", { id: created.body.id })).toBe(`Automation Digest (${created.body.id}). ${why}`);

    await ensureMember(here.orgId, userId);
    expect(await seen()).toEqual(both({ due: true, last_result: null }));
    expect(await due()).toBe(2);
    expect(await read("automation_get", { id: created.body.id })).toBe(`Automation Digest (${created.body.id}).`);
    await tick(new Date("2031-03-06T09:00:20Z"));
    expect(await fired()).toEqual([userId, userId, userId, userId]);
    expect(await db.select({ id: schedules.id }).from(schedules).where(and(eq(schedules.orgId, here.orgId), eq(schedules.enabled, true)))).toHaveLength(2);
  });
});
