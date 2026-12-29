import { beforeAll, describe, expect, test } from "bun:test";
import { db } from "../src/db/client";
import { providerEvents, runs, spendEntries } from "../src/db/schema";
import { priceRunUsage } from "../src/runs/spend";
import { measureTaskTokenUsage } from "../src/runs/token-usage";
import { uid } from "./helpers";

describe("measureTaskTokenUsage (Postgres integration)", () => {
  const orgA = `tok-org-a-${uid()}`;
  const orgB = `tok-org-b-${uid()}`;
  const threadOpenCode = uid("thr-oc");
  const threadCodex = uid("thr-cdx");
  const threadOtherOrg = uid("thr-orgb");
  const runOc1 = uid("run-oc1");
  const runOc2 = uid("run-oc2");
  const runCdx = uid("run-cdx");
  const runOld = uid("run-old");
  const runOrgB = uid("run-orgb");

  beforeAll(async () => {
    const now = new Date();
    const threeDaysAgo = new Date(now.getTime() - 72 * 3_600_000);

    await db.insert(runs).values([
      {
        id: runOc1,
        orgId: orgA,
        userId: "user-a",
        prompt: "turn 1",
        model: "claude-sonnet-4",
        engine: "opencode",
        status: "completed",
        threadId: threadOpenCode,
        origin: "internal:e2e",
        createdAt: now,
      },
      {
        id: runOc2,
        orgId: orgA,
        userId: "user-a",
        prompt: "turn 2",
        model: "claude-sonnet-4",
        engine: "pi",
        status: "completed",
        threadId: threadOpenCode,
        origin: "internal:e2e",
        createdAt: now,
      },
      {
        id: runCdx,
        orgId: orgA,
        userId: "user-a",
        prompt: "codex turn",
        model: "gpt-5",
        engine: "codex",
        status: "completed",
        threadId: threadCodex,
        origin: "internal:e2e",
        createdAt: now,
      },
      {
        id: runOld,
        orgId: orgA,
        userId: "user-a",
        prompt: "stale turn",
        model: "claude-sonnet-4",
        engine: "opencode",
        status: "completed",
        threadId: uid("thr-old"),
        origin: "internal:e2e",
        createdAt: threeDaysAgo,
      },
      {
        id: runOrgB,
        orgId: orgB,
        userId: "user-b",
        prompt: "other org turn",
        model: "claude-sonnet-4",
        engine: "opencode",
        status: "completed",
        threadId: threadOtherOrg,
        origin: "internal:e2e",
        createdAt: now,
      },
    ]);

    await db.insert(providerEvents).values([
      {
        id: `pe-${runOc1}-1`,
        runId: runOc1,
        threadId: threadOpenCode,
        seq: 1,
        provider: "opencode",
        eventType: "part.step-finish",
        payload: JSON.stringify({
          cost: 0.04,
          costSource: "provider_generation",
          tokens: {
            input: 1000,
            output: 250,
            cache: { read: 3000, write: 200 },
            total: 4450,
          },
        }),
      },
      {
        id: `pe-${runOc2}-1`,
        runId: runOc2,
        threadId: threadOpenCode,
        seq: 1,
        provider: "pi",
        eventType: "part.step-finish",
        payload: JSON.stringify({
          cost: 0.02,
          tokens: {
            input: 500,
            output: 150,
            cache: { read: 1500, write: 0 },
            total: 2150,
          },
        }),
      },
      // Codex cumulative activity events under one nativeCallId plus V2 t3 snapshot.
      {
        id: `pe-${runCdx}-1`,
        runId: runCdx,
        threadId: threadCodex,
        seq: 1,
        provider: "t3",
        eventType: "t3.activity.task.progress",
        nativeCallId: "task-cdx-1",
        payload: JSON.stringify({
          id: "a1",
          kind: "task.progress",
          payload: {
            typedUsage: { inputTokens: 400, outputTokens: 100, cachedInputTokens: 600, costUsd: 0.01 },
          },
        }),
      },
      {
        id: `pe-${runCdx}-2`,
        runId: runCdx,
        threadId: threadCodex,
        seq: 2,
        provider: "t3",
        eventType: "t3.activity.task.completed",
        nativeCallId: "task-cdx-1",
        payload: JSON.stringify({
          id: "a2",
          kind: "task.completed",
          payload: {
            state: {
              costUsd: 0.03,
              typedUsage: { inputTokens: 800, outputTokens: 200, cachedInputTokens: 1200 },
            },
          },
        }),
      },
      {
        id: `pe-${runCdx}-snap`,
        runId: runCdx,
        threadId: threadCodex,
        seq: 3,
        provider: "t3",
        eventType: "part.step-finish",
        payload: JSON.stringify({
          tokens: { input: 35_000, output: 800, total: 35_800 },
          contextWindow: 200_000,
        }),
      },
      {
        id: `pe-${runOld}-1`,
        runId: runOld,
        threadId: runOld,
        seq: 1,
        provider: "opencode",
        eventType: "part.step-finish",
        payload: JSON.stringify({
          cost: 0.09,
          tokens: { input: 9000, output: 1000, total: 10000 },
        }),
      },
      {
        id: `pe-${runOrgB}-1`,
        runId: runOrgB,
        threadId: threadOtherOrg,
        seq: 1,
        provider: "opencode",
        eventType: "part.step-finish",
        payload: JSON.stringify({
          cost: 0.99,
          tokens: { input: 99_000, output: 1_000, total: 100_000 },
        }),
      },
    ]);

    await db.insert(spendEntries).values([
      {
        chargeKey: runOc1,
        orgId: orgA,
        userId: "user-a",
        costUsd: 0.04,
        tokens: 4450,
        source: "provider_generation",
      },
      {
        chargeKey: runOc2,
        orgId: orgA,
        userId: "user-a",
        costUsd: 0.02,
        tokens: 2150,
        source: "usage",
      },
      // Unpriced entry must be excluded from settledCostUsd / totalCostUsd.
      {
        chargeKey: runCdx,
        orgId: orgA,
        userId: "user-a",
        costUsd: 0,
        tokens: 2200,
        source: "unpriced",
      },
      {
        chargeKey: runOrgB,
        orgId: orgB,
        userId: "user-b",
        costUsd: 0.99,
        tokens: 100_000,
        source: "usage",
      },
    ]);
  });

  test("aggregates multi-engine tasks, excludes unpriced spend entries, and matches priceRunUsage", async () => {
    const report = await measureTaskTokenUsage({ orgId: orgA, sinceHours: 24 });
    expect(report.cohort.threadCount).toBe(2);
    expect(report.cohort.totalRuns).toBe(3);

    const ocTask = report.tasks.find((t) => t.threadId === threadOpenCode)!;
    expect(ocTask.runCount).toBe(2);
    expect(ocTask.engines).toEqual(["opencode", "pi"]);
    expect(ocTask.inputTokens).toBe(1500);
    expect(ocTask.outputTokens).toBe(400);
    expect(ocTask.cacheReadTokens).toBe(4500);
    expect(ocTask.cacheWriteTokens).toBe(200);
    expect(ocTask.totalTokens).toBe(6600);
    expect(ocTask.cacheHitRate).toBeCloseTo(4500 / 6000, 6);
    expect(ocTask.settledCostUsd).toBeCloseTo(0.06, 6);

    const cdxTask = report.tasks.find((t) => t.threadId === threadCodex)!;
    expect(cdxTask.runCount).toBe(1);
    expect(cdxTask.totalTokens).toBe(2200);
    expect(cdxTask.settledCostUsd).toBeNull();
    expect(cdxTask.runs[0]!.usage.accountingMode).toBe("mixed");
    expect(cdxTask.runs[0]!.usage.snapshot?.totalTokens).toBe(35_800);

    // Shared parser guarantees spend.ts and token-usage.ts compute identical run tokens.
    const pricedCdx = await priceRunUsage(runCdx);
    expect(pricedCdx.tokens).toBe(cdxTask.totalTokens);
    expect(pricedCdx.cost).toBeCloseTo(0.03, 6);

    expect(report.cohort.totalTokens).toBe(8800);
    expect(report.cohort.medianTokensPerTask).toBe(4400);
    expect(report.cohort.totalCostUsd).toBeCloseTo(0.06, 6);
  });

  test("enforces org isolation fail-closed and engine filtering", async () => {
    const crossOrg = await measureTaskTokenUsage({ orgId: orgA, threadId: threadOtherOrg });
    expect(crossOrg.cohort.threadCount).toBe(0);
    expect(crossOrg.tasks).toEqual([]);

    const codexOnly = await measureTaskTokenUsage({ orgId: orgA, engine: "codex" });
    expect(codexOnly.cohort.threadCount).toBe(1);
    expect(codexOnly.tasks[0]!.threadId).toBe(threadCodex);
  });
});
