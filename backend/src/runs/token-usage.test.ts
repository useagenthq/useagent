import { describe, expect, test } from "bun:test";
import {
  formatTaskTokenUsageReport,
  parseMeasureTaskTokensArgs,
} from "../../scripts/measure-task-tokens";
import {
  aggregateTaskTokenUsage,
  cacheHitRate,
  percentile,
  summarizeTaskTokenCohort,
  type TaskRunRow,
  type TaskUsageEventRow,
} from "./token-usage";
import { summarizeRunUsageEvents, type UsageEventRow } from "./usage-events";

function activityEvent(
  runId: string,
  id: string,
  callId: string | null,
  payload: Record<string, unknown>,
): TaskUsageEventRow {
  return {
    id,
    runId,
    provider: "t3",
    eventType: "t3.activity.task.progress",
    nativeCallId: callId,
    payload: JSON.stringify({ id, kind: "task.progress", payload }),
  };
}

describe("shared usage-events parser", () => {
  test("sums OpenCode and Pi step-finish frames with full token breakdown and settled flag", () => {
    const rows: UsageEventRow[] = [
      {
        id: "e1",
        provider: "opencode",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({
          cost: 0.015,
          costSource: "provider_generation",
          tokens: {
            input: 1000,
            output: 200,
            reasoning: 50,
            cache: { read: 3000, write: 400 },
            total: 4650,
          },
        }),
      },
      {
        id: "e2",
        provider: "pi",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({
          cost: 0.005,
          tokens: {
            input: 500,
            output: 100,
            cache: { read: 1000, write: 0 },
          },
        }),
      },
      {
        id: "e-bad",
        provider: "opencode",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: "{not valid json",
      },
    ];

    const summary = summarizeRunUsageEvents("run-1", rows);
    expect(summary).toEqual({
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 4000,
      cacheWriteTokens: 400,
      reasoningTokens: 50,
      totalTokens: 6250,
      cost: 0.02,
      priced: true,
      settled: true,
      accountingMode: "per_call",
      malformedEvents: 1,
      snapshot: null,
    });
  });

  test("deduplicates cumulative t3.activity.* usage by nativeCallId and keeps V2 t3 step-finish snapshots separate", () => {
    const rows: UsageEventRow[] = [
      activityEvent("run-t3", "a1", "call-1", {
        typedUsage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 400, costUsd: 0.01 },
      }),
      activityEvent("run-t3", "a2", "call-1", {
        state: {
          costUsd: 0.03,
          typedUsage: {
            inputTokens: 300,
            outputTokens: 60,
            cachedInputTokens: 900,
            reasoningOutputTokens: 40,
          },
        },
      }),
      activityEvent("run-t3", "b1", null, {
        data: {
          item: {
            state: {
              typedUsage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
            },
          },
        },
      }),
      {
        id: "snap-1",
        provider: "t3",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({
          tokens: { input: 40_000, output: 1_000, cache: { read: 20_000 }, total: 61_000 },
          contextWindow: 200_000,
        }),
      },
    ];

    const summary = summarizeRunUsageEvents("run-t3", rows);
    expect(summary.inputTokens).toBe(350);
    expect(summary.outputTokens).toBe(70);
    expect(summary.cacheReadTokens).toBe(900);
    expect(summary.reasoningTokens).toBe(40);
    expect(summary.totalTokens).toBe(1360);
    expect(summary.cost).toBeCloseTo(0.03, 6);
    expect(summary.accountingMode).toBe("mixed");
    expect(summary.snapshot).toEqual({
      inputTokens: 40_000,
      outputTokens: 1_000,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 61_000,
      frames: 1,
      contextWindow: 200_000,
    });
  });

  test("marks snapshot-only t3 runs as context_snapshot with zero per-call totals", () => {
    const summary = summarizeRunUsageEvents("run-snap", [
      {
        id: "snap-only",
        provider: "t3",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({
          tokens: { input: 12_000, output: 300, total: 12_300 },
          contextWindow: 128_000,
        }),
      },
    ]);
    expect(summary.accountingMode).toBe("context_snapshot");
    expect(summary.totalTokens).toBe(0);
    expect(summary.cost).toBe(0);
    expect(summary.snapshot?.totalTokens).toBe(12_300);
    expect(summary.snapshot?.contextWindow).toBe(128_000);
  });
});

describe("per-task aggregation and cohort stats", () => {
  test("computes cache hit rate, median, p95, avg per run, and settled cost", () => {
    expect(cacheHitRate(0, 0)).toBeNull();
    expect(cacheHitRate(750, 250)).toBeCloseTo(0.75, 6);
    expect(percentile([100, 200, 300, 400], 0.5)).toBe(250);
    expect(percentile([100, 200, 300, 1000], 0.95)).toBeCloseTo(895, 6);

    const now = new Date();
    const runRows: TaskRunRow[] = [
      { id: "r1", threadId: "t1", engine: "opencode", model: "claude-sonnet", status: "completed", createdAt: now },
      { id: "r2", threadId: "t1", engine: "opencode", model: "claude-sonnet", status: "completed", createdAt: now },
      { id: "r3", threadId: "t2", engine: "codex", model: "gpt-5", status: "completed", createdAt: now },
      { id: "r4", threadId: "t3", engine: "claude", model: "claude-opus", status: "completed", createdAt: now },
    ];
    const events: TaskUsageEventRow[] = [
      {
        id: "e1",
        runId: "r1",
        provider: "opencode",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({ tokens: { input: 200, output: 100, cache: { read: 800 }, total: 1100 } }),
      },
      {
        id: "e2",
        runId: "r2",
        provider: "opencode",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({ tokens: { input: 300, output: 100, cache: { read: 500 }, total: 900 } }),
      },
      activityEvent("r3", "a1", "call-1", {
        typedUsage: { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 3000, totalTokens: 4500 },
      }),
      {
        id: "snap",
        runId: "r4",
        provider: "t3",
        eventType: "part.step-finish",
        nativeCallId: null,
        payload: JSON.stringify({ tokens: { input: 5000, output: 100, total: 5100 } }),
      },
    ];
    const settled = new Map<string, number>([
      ["r1", 0.05],
      ["r2", 0.03],
      ["r3", 0.12],
    ]);

    const tasks = aggregateTaskTokenUsage(runRows, events, settled);
    expect(tasks).toHaveLength(3);
    const t1 = tasks.find((t) => t.threadId === "t1")!;
    expect(t1.runCount).toBe(2);
    expect(t1.inputTokens).toBe(500);
    expect(t1.outputTokens).toBe(200);
    expect(t1.cacheReadTokens).toBe(1300);
    expect(t1.totalTokens).toBe(2000);
    expect(t1.cacheHitRate).toBeCloseTo(1300 / 1800, 6);
    expect(t1.settledCostUsd).toBeCloseTo(0.08, 6);

    const t3 = tasks.find((t) => t.threadId === "t3")!;
    expect(t3.snapshotOnlyRuns).toBe(1);
    expect(t3.totalTokens).toBe(0);
    expect(t3.cacheHitRate).toBeNull();
    expect(t3.settledCostUsd).toBeNull();

    const cohort = summarizeTaskTokenCohort(tasks);
    expect(cohort.threadCount).toBe(3);
    expect(cohort.totalRuns).toBe(4);
    expect(cohort.snapshotOnlyRuns).toBe(1);
    expect(cohort.totalTokens).toBe(6500);
    expect(cohort.medianTokensPerTask).toBe(2000);
    expect(cohort.p95TokensPerTask).toBeCloseTo(4250, 6);
    expect(cohort.avgTokensPerRun).toBeCloseTo(6500 / 3, 6);
    expect(cohort.totalCostUsd).toBeCloseTo(0.2, 6);

    const rendered = formatTaskTokenUsageReport({ cohort, tasks });
    expect(rendered).toContain("# Task Token Usage Report");
    expect(rendered).toContain("t1");
    expect(rendered).not.toContain("\u2014");
  });
});

describe("measure-task-tokens CLI argument parsing", () => {
  test("parses valid flags and rejects malformed or unknown arguments", () => {
    expect(
      parseMeasureTaskTokensArgs([
        "--json",
        "--since-hours",
        "24",
        "--limit",
        "10",
        "--org",
        "org-1",
        "--thread",
        "thread-1",
        "--engine",
        "opencode",
      ]),
    ).toEqual({
      json: true,
      help: false,
      sinceHours: 24,
      limit: 10,
      orgId: "org-1",
      threadId: "thread-1",
      engine: "opencode",
    });

    expect(parseMeasureTaskTokensArgs(["-h"]).help).toBe(true);
    expect(parseMeasureTaskTokensArgs(["--help"]).help).toBe(true);
    expect(() => parseMeasureTaskTokensArgs(["--limit", "0"])).toThrow("--limit");
    expect(() => parseMeasureTaskTokensArgs(["--since-hours", "-5"])).toThrow("--since-hours");
    expect(() => parseMeasureTaskTokensArgs(["--org"])).toThrow("--org requires a value");
    expect(() => parseMeasureTaskTokensArgs(["--bogus"])).toThrow("Unknown option");
  });
});
