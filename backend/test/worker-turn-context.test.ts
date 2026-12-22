import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { db } from "../src/db/client";
import { providerEvents, runs } from "../src/db/schema";
import { buildExecutionCapabilitySnapshot } from "../src/engines/execution-capabilities";
import { composeRunTurnPrompt, type EngineRunContext } from "../src/engines/types";
import { turnPreambleHashes } from "../src/engines/turn-prompt";
import { BLOCK_FOOTER, BLOCK_HEADER, memoryItemKey } from "../src/memory/memory-block";
import { CONTEXT_RETRIEVED } from "../src/memory/retrieval-ledger";
import type { ScopedRecall } from "../src/memory/team-memory";
import { createRun, getRun, setRunEngineSession } from "../src/runs/repo";
import { liveActorRunIds, RUNS_ROOT, spawnWorker } from "../src/worker";
import { DEV_ORG_ID } from "../src/dev-org";

// The worker starts the engine adapter while the turn's prompt-only context is
// still being gathered; the adapter awaits it just before composing the prompt.
// The adapter, its dispatch gate, the bot lookup and memory recall are replaced
// at their module boundary so the ordering can be observed without a sandbox.

const engines = { ...(await import("../src/engines")) };
const login = { ...(await import("../src/engines/sandbox-login")) };
const bots = { ...(await import("../src/bots/prompt-context")) };
const memory = { ...(await import("../src/memory/team-memory")) };
const catalogService = { ...(await import("../src/resources/catalog-service")) };
const skillsRepo = { ...(await import("../src/skills/repo")) };

const ORG_ID = DEV_ORG_ID;
const EXECUTION = buildExecutionCapabilitySnapshot({
  runtime: "sandbox",
  workspaceRoot: "/work",
  gatewayAvailable: true,
  desktopAvailability: "on_demand",
});

type Adapter = (ctx: EngineRunContext) => Promise<void>;
let adapter: Adapter = async () => {};
let botContext: () => Promise<{ identity: string; delegation: string }> = async () => ({ identity: "", delegation: "" });
let catalogRepoName = "acme/api";
let recallImpl: (prompt: string) => Promise<ScopedRecall> = async () => ({
  rendered: "",
  renderedEntries: [],
  items: [],
  truncated: false,
  latencyMs: 0,
  degraded: false,
});
const recalledPrompts: string[] = [];
const catalogLookupOrgs: string[] = [];
const threads: string[] = [];

beforeAll(() => {
  mock.module("../src/engines", () => ({
    ...engines,
    runProviderTurn: async (_provider: string, ctx: EngineRunContext) => {
      await adapter(ctx);
      return true;
    },
  }));
  mock.module("../src/engines/sandbox-login", () => ({ ...login, dispatchReadyForUser: async () => true }));
  mock.module("../src/bots/prompt-context", () => ({ ...bots, botContextForTurn: () => botContext() }));
  mock.module("../src/memory/team-memory", () => ({
    ...memory,
    recallScopedMemory: async (prompt: string) => {
      recalledPrompts.push(prompt);
      return recallImpl(prompt);
    },
  }));
  mock.module("../src/resources/catalog-service", () => ({
    ...catalogService,
    productionResourceCatalogService: {
      providerIds: () => ["github"],
      async search() {
        return {
          status: "available" as const,
          items: [{
            catalogRef: "rc_acme",
            provider: "github",
            kind: "code.repository",
            name: catalogRepoName,
            locator: { type: "github.repository", repository: catalogRepoName },
            metadata: {},
          }],
          nextCursor: null,
          complete: true,
        };
      },
    },
  }));
  mock.module("../src/skills/repo", () => ({
    ...skillsRepo,
    listSkillCatalogForOrg: async (orgId: string) => {
      catalogLookupOrgs.push(orgId);
      return [{
        id: "skill-deploy-billing",
        kind: "playbook" as const,
        name: "deploy-billing",
        description: "Deploy the billing service with migration verification.",
        tags: ["deploy", "billing"],
        currentVersion: 1,
      }];
    },
  }));
});

afterAll(async () => {
  mock.module("../src/engines", () => engines);
  mock.module("../src/engines/sandbox-login", () => login);
  mock.module("../src/bots/prompt-context", () => bots);
  mock.module("../src/memory/team-memory", () => memory);
  mock.module("../src/resources/catalog-service", () => catalogService);
  mock.module("../src/skills/repo", () => skillsRepo);
  await Promise.all(threads.map((threadId) => rm(join(RUNS_ROOT, threadId), { recursive: true, force: true })));
});

afterEach(() => {
  delete process.env.MEMORY_API_URL;
  catalogRepoName = "acme/api";
  recalledPrompts.length = 0;
  catalogLookupOrgs.length = 0;
  recallImpl = async () => ({
    rendered: "",
    renderedEntries: [],
    items: [],
    truncated: false,
    latencyMs: 0,
    degraded: false,
  });
});

async function runTurn(input: {
  prompt: string;
  engine?: "opencode" | "claude";
  threadId?: string;
  parentRunId?: string | null;
  userId?: string | null;
  repos?: string[];
}): Promise<string> {
  const id = crypto.randomUUID();
  const threadId = input.threadId ?? id;
  threads.push(threadId);
  await createRun({
    id,
    prompt: input.prompt,
    model: "test-model",
    engine: input.engine ?? "opencode",
    orgId: ORG_ID,
    userId: input.userId ?? null,
    parentRunId: input.parentRunId ?? null,
    threadId,
    repos: input.repos ?? [],
    memoryScope: "org",
  });
  spawnWorker(id);
  const deadline = Date.now() + 10_000;
  while (liveActorRunIds().includes(id)) {
    if (Date.now() > deadline) throw new Error("the turn never settled");
    await Bun.sleep(10);
  }
  return id;
}

/** A turn the fake adapter completes after composing its prompt the way the
 *  real adapters do, once the sandbox would be ready. */
function completingAdapter(resumed: boolean, onStart: () => void = () => {}): { prompt: () => string; ctx: () => EngineRunContext } {
  let composed = "";
  let seen: EngineRunContext | null = null;
  adapter = async (ctx) => {
    seen = ctx;
    onStart();
    composed = await composeRunTurnPrompt(ctx, resumed, EXECUTION);
    await ctx.markPromptDelivered?.();
    ctx.setSummary("done", 1);
  };
  return { prompt: () => composed, ctx: () => seen! };
}

describe("turn context overlaps sandbox preparation", () => {
  test("the adapter starts while the context is still being gathered and composes with it", async () => {
    const sandboxAcquired = Promise.withResolvers<void>();
    // The context cannot finish until the adapter has started: a worker that
    // gathered it before starting the engine would never settle this turn.
    botContext = async () => {
      await sandboxAcquired.promise;
      return { identity: "BOT_IDENTITY\n", delegation: "" };
    };
    let pendingAtStart = false;
    const turn = completingAdapter(false, () => {
      pendingAtStart = turn.ctx().turnContext === "";
      sandboxAcquired.resolve();
    });

    const runId = await runTurn({ prompt: "inspect the repository" });

    expect(pendingAtStart).toBe(true);
    expect(turn.prompt()).toContain("BOT_IDENTITY\n");
    const run = await getRun(runId);
    expect(run?.status).toBe("completed");
    expect(run?.preambleHashes).toEqual(turn.ctx().deliveredPreamble!);
  });

  test("a context failure fails the run as the worker error it was before the overlap", async () => {
    botContext = async () => {
      throw new Error("bot roster unavailable");
    };
    completingAdapter(false);

    const run = await getRun(await runTurn({ prompt: "inspect the repository" }));

    expect(run?.status).toBe("failed");
    expect(run?.summary).toBe("worker error: bot roster unavailable");
  });
});

describe("resumed preamble and recall on follow-ups", () => {
  test("a Claude Code chat from before the rule about programs left running gets it on its next turn, then never again", async () => {
    botContext = async () => ({ identity: "", delegation: "" });
    const rule = "<programs_left_running>";
    const first = completingAdapter(false);
    const rootId = await runTurn({ prompt: "hello", engine: "claude" });
    expect(first.prompt()).toContain(rule);
    await setRunEngineSession(rootId, "ses-old");
    // As the release before the rule stored it.
    const { engine: _engine, ...before } = first.ctx();
    await db.update(runs).set({ preambleHashes: turnPreambleHashes(before, EXECUTION) }).where(eq(runs.id, rootId));

    const second = completingAdapter(true);
    const secondId = await runTurn({ prompt: "and now?", engine: "claude", threadId: rootId, parentRunId: rootId });
    expect(second.prompt()).toContain(rule);
    await setRunEngineSession(secondId, "ses-old");
    const third = completingAdapter(true);
    await runTurn({ prompt: "and then?", engine: "claude", threadId: rootId, parentRunId: secondId });
    expect(third.prompt()).not.toContain(rule);

    const other = completingAdapter(false);
    await runTurn({ prompt: "hello" });
    expect(other.prompt()).not.toContain(rule);
  });

  test("a resumed follow-up skips the rule blocks its session holds; a short acknowledgement skips recall", async () => {
    process.env.MEMORY_API_URL = "http://memory.invalid";
    botContext = async () => ({ identity: "", delegation: "" });
    const first = completingAdapter(false);
    const rootId = await runTurn({ prompt: "deploy the billing service" });
    expect(first.prompt()).toContain("<workflow_routing>");
    expect(first.prompt()).toContain("<skill_catalog>");
    expect(first.prompt()).toContain("deploy-billing");
    expect(catalogLookupOrgs).toEqual([ORG_ID]);
    expect(recalledPrompts).toEqual(["deploy the billing service"]);
    await setRunEngineSession(rootId, "ses-1");
    const rootCatalogHash = (await getRun(rootId))?.preambleHashes?.catalog;
    expect(typeof rootCatalogHash).toBe("string");

    const ack = completingAdapter(true);
    const ackId = await runTurn({ prompt: "ok thanks", threadId: rootId, parentRunId: rootId });
    expect(ack.ctx().priorPreamble).toEqual((await getRun(rootId))?.preambleHashes ?? null);
    expect(ack.ctx().skillCatalogContext).toBe("");
    expect(ack.prompt()).not.toContain("<workflow_routing>");
    expect(ack.prompt()).not.toContain("<skill_catalog>");
    expect(ack.prompt()).toContain("<current_user_request>\nok thanks\n</current_user_request>");
    expect((await getRun(ackId))?.preambleHashes?.catalog).toBe(rootCatalogHash);
    expect(catalogLookupOrgs).toEqual([ORG_ID]);
    expect(recalledPrompts).toEqual(["deploy the billing service"]);
    await setRunEngineSession(ackId, "ses-1");

    const followup = completingAdapter(true);
    const followupId = await runTurn({
      prompt: "what changed in the billing deploy?",
      threadId: rootId,
      parentRunId: ackId,
    });
    expect(catalogLookupOrgs).toEqual([ORG_ID, ORG_ID]);
    expect(followup.ctx().skillCatalogContext).toContain("deploy-billing");
    expect(followup.ctx().priorPreamble?.catalog).toBe(rootCatalogHash);
    expect(followup.prompt()).not.toContain("<skill_catalog>");
    expect(recalledPrompts).toEqual([
      "deploy the billing service",
      "what changed in the billing deploy?",
    ]);
    await setRunEngineSession(followupId, "ses-1");

    completingAdapter(true);
    await runTurn({ prompt: "deploy", threadId: rootId, parentRunId: followupId });
    expect(catalogLookupOrgs).toEqual([ORG_ID, ORG_ID, ORG_ID]);
    expect(recalledPrompts).toEqual([
      "deploy the billing service",
      "what changed in the billing deploy?",
      "deploy",
    ]);
  });

  test("a resumed turn omits unchanged resource_access_snapshot across runs, resends on legacy rows, and resends when repos or inventory change", async () => {
    botContext = async () => ({ identity: "", delegation: "" });
    const first = completingAdapter(false);
    const rootId = await runTurn({
      prompt: "inspect acme/api",
      userId: "user-resource-dedupe",
      repos: ["acme/api:main"],
    });
    expect(first.prompt()).toContain("<resource_access_snapshot>");
    expect(first.prompt()).not.toContain("bindingId");
    const rootRun = await getRun(rootId);
    expect(typeof rootRun?.preambleHashes?.resources).toBe("string");
    await setRunEngineSession(rootId, "ses-res-1");

    const sameRepos = completingAdapter(true);
    const sameReposId = await runTurn({
      prompt: "check the tests",
      threadId: rootId,
      parentRunId: rootId,
      userId: "user-resource-dedupe",
      repos: ["acme/api:main"],
    });
    expect(sameRepos.ctx().priorPreamble?.resources).toBe(rootRun?.preambleHashes?.resources);
    expect(sameRepos.ctx().resourceContext).toBe(first.ctx().resourceContext);
    expect(sameRepos.prompt()).not.toContain("<resource_access_snapshot>");
    expect((await getRun(sameReposId))?.preambleHashes?.resources).toBe(
      rootRun?.preambleHashes?.resources,
    );
    await setRunEngineSession(sameReposId, "ses-res-1");

    // Simulate a legacy row persisted before `resources` was added to preambleHashes.
    const sameReposRun = await getRun(sameReposId);
    await db
      .update(runs)
      .set({
        preambleHashes: {
          rules: sameReposRun!.preambleHashes!.rules,
          catalog: sameReposRun!.preambleHashes!.catalog,
          bots: sameReposRun!.preambleHashes!.bots,
        },
      })
      .where(eq(runs.id, sameReposId));

    const legacyFollowup = completingAdapter(true);
    const legacyFollowupId = await runTurn({
      prompt: "re-check after legacy row",
      threadId: rootId,
      parentRunId: sameReposId,
      userId: "user-resource-dedupe",
      repos: ["acme/api:main"],
    });
    expect(legacyFollowup.ctx().priorPreamble?.resources).toBeUndefined();
    expect(legacyFollowup.prompt()).toContain("<resource_access_snapshot>");
    expect((await getRun(legacyFollowupId))?.preambleHashes?.resources).toBe(
      rootRun?.preambleHashes?.resources,
    );
    await setRunEngineSession(legacyFollowupId, "ses-res-1");

    const changedRepos = completingAdapter(true);
    const changedReposId = await runTurn({
      prompt: "compare the second repository",
      threadId: rootId,
      parentRunId: legacyFollowupId,
      userId: "user-resource-dedupe",
      repos: ["acme/api:main", "acme/web:main"],
    });
    expect(changedRepos.ctx().resourceContext).toContain('"repository":"acme/web"');
    const repoSnapshotMatch = changedRepos.prompt().match(
      /<resource_access_snapshot>[\s\S]*?<\/resource_access_snapshot>/,
    );
    expect(repoSnapshotMatch?.[0]).toContain('"repository":"acme/web"');
    const changedReposRun = await getRun(changedReposId);
    expect(typeof changedReposRun?.preambleHashes?.resources).toBe("string");
    expect(changedReposRun?.preambleHashes?.resources).not.toBe(
      rootRun?.preambleHashes?.resources,
    );
    await setRunEngineSession(changedReposId, "ses-res-1");

    catalogRepoName = "acme/infra";
    const changedInventory = completingAdapter(true);
    const changedInventoryId = await runTurn({
      prompt: "check newly connected repository",
      threadId: rootId,
      parentRunId: changedReposId,
      userId: "user-resource-dedupe",
      repos: ["acme/api:main", "acme/web:main"],
    });
    const invSnapshotMatch = changedInventory.prompt().match(
      /<resource_access_snapshot>[\s\S]*?<\/resource_access_snapshot>/,
    );
    expect(invSnapshotMatch?.[0]).toContain('"sampleNames":["acme/infra"]');
    const changedInventoryRun = await getRun(changedInventoryId);
    expect(typeof changedInventoryRun?.preambleHashes?.resources).toBe("string");
    expect(changedInventoryRun?.preambleHashes?.resources).not.toBe(
      changedReposRun?.preambleHashes?.resources,
    );
  });

  test("resumed follow-ups deduplicate recalled memory while retrieval ledger stays truthful", async () => {
    process.env.MEMORY_API_URL = "http://memory.invalid";
    botContext = async () => ({ identity: "", delegation: "" });

    const makeRecall = (facts: readonly string[]): ScopedRecall => {
      const lines = facts.map((fact) => `- ${fact}`);
      return {
        rendered: `${BLOCK_HEADER}\n${lines.join("\n")}\n${BLOCK_FOOTER}\n\n`,
        renderedEntries: lines.map((line) => ({ key: memoryItemKey(line), line })),
        items: facts.map((content, idx) => ({
          kind: "memory" as const,
          content,
          sourceScope: "org" as const,
          citation: { provider: "tencent-memorycore" as const, assetId: `a-${idx}`, layer: "l1" as const },
          trust: "reference" as const,
        })),
        truncated: false,
        latencyMs: 5,
        degraded: false,
      };
    };

    const ledgerItems = async (runId: string): Promise<string[]> => {
      const [row] = await db
        .select({ payload: providerEvents.payload })
        .from(providerEvents)
        .where(and(eq(providerEvents.runId, runId), eq(providerEvents.eventType, CONTEXT_RETRIEVED)));
      const parsed = row ? JSON.parse(row.payload) as { items: Array<{ content: string }> } : null;
      return parsed?.items.map((item) => item.content) ?? [];
    };

    // Turn 1 (fresh): receives both facts and records both in ledger + preambleHashes
    recallImpl = async () => makeRecall(["Org persona: Bun + Postgres", "API runs on port 3201"]);
    const t1 = completingAdapter(false);
    const run1Id = await runTurn({ prompt: "inspect service architecture" });
    expect(t1.prompt()).toContain("Org persona: Bun + Postgres");
    expect(t1.prompt()).toContain("API runs on port 3201");
    expect(await ledgerItems(run1Id)).toEqual(["Org persona: Bun + Postgres", "API runs on port 3201"]);
    await setRunEngineSession(run1Id, "ses-mem-1");

    // Turn 2 (resumed): exact same recall is omitted from prompt, but ledger still records it
    const t2 = completingAdapter(true);
    const run2Id = await runTurn({ prompt: "explain the worker queue", threadId: run1Id, parentRunId: run1Id });
    expect(t2.prompt()).not.toContain(BLOCK_HEADER);
    expect(t2.prompt()).not.toContain("Org persona: Bun + Postgres");
    expect(t2.prompt()).not.toContain("API runs on port 3201");
    expect(await ledgerItems(run2Id)).toEqual(["Org persona: Bun + Postgres", "API runs on port 3201"]);
    await setRunEngineSession(run2Id, "ses-mem-1");

    // Turn 3 (resumed): one duplicate + one novel fact -> only novel fact is injected; ledger records both
    recallImpl = async () => makeRecall(["Org persona: Bun + Postgres", "Gateway runs on port 3202"]);
    const t3 = completingAdapter(true);
    const run3Id = await runTurn({ prompt: "how does gateway work?", threadId: run1Id, parentRunId: run2Id });
    expect(t3.prompt()).toContain(BLOCK_HEADER);
    expect(t3.prompt()).toContain("- Gateway runs on port 3202");
    expect(t3.prompt()).not.toContain("Org persona: Bun + Postgres");
    expect(await ledgerItems(run3Id)).toEqual(["Org persona: Bun + Postgres", "Gateway runs on port 3202"]);
    const run3 = await getRun(run3Id);
    expect(run3?.preambleHashes?.memoryKeys).toHaveLength(3);
    await setRunEngineSession(run3Id, "ses-mem-1");

    // Turn 4 (fresh fallback): re-sends full recall even though session had prior memoryKeys
    const t4 = completingAdapter(false);
    await runTurn({ prompt: "summarize both ports", threadId: run1Id, parentRunId: run3Id });
    expect(t4.prompt()).toContain("Org persona: Bun + Postgres");
    expect(t4.prompt()).toContain("Gateway runs on port 3202");
  });

  test("bot-owned thread deduplicates unchanged botIdentity on resumed turns and resends on rule change", async () => {
    const idV1 = "<bot_assignment>\nStanding rules:\nCite every claim.\n</bot_assignment>\n";
    const idV2 = "<bot_assignment>\nStanding rules:\nCite every claim with timestamps.\n</bot_assignment>\n";

    botContext = async () => ({ identity: idV1, delegation: "" });
    const t1 = completingAdapter(false);
    const run1Id = await runTurn({ prompt: "check staging logs" });
    expect(t1.prompt()).toContain(idV1);
    const run1 = await getRun(run1Id);
    expect(typeof run1?.preambleHashes?.botIdentity).toBe("string");
    await setRunEngineSession(run1Id, "ses-bot-1");

    // Turn 2 (resumed, same bot rules): omits <bot_assignment>
    const t2 = completingAdapter(true);
    const run2Id = await runTurn({ prompt: "what else failed?", threadId: run1Id, parentRunId: run1Id });
    expect(t2.prompt()).not.toContain("<bot_assignment>");
    await setRunEngineSession(run2Id, "ses-bot-1");

    // Turn 3 (resumed, bot rules edited): resends updated <bot_assignment>
    botContext = async () => ({ identity: idV2, delegation: "" });
    const t3 = completingAdapter(true);
    const run3Id = await runTurn({ prompt: "summarize with timestamps", threadId: run1Id, parentRunId: run2Id });
    expect(t3.prompt()).toContain(idV2);
    const run3 = await getRun(run3Id);
    expect(run3?.preambleHashes?.botIdentity).not.toBe(run1?.preambleHashes?.botIdentity);
  });
});
