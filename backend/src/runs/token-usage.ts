/**
 * Per-task (per-thread) and cohort token usage aggregation built directly on
 * the shared provider-event usage parser (`usage-events.ts`) and settled spend
 * entries (`spend.ts`).
 */
import { and, asc, desc, eq, gte, inArray, like, ne, or, sql } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { ENGINE_IDS, providerEvents, runs, spendEntries, type EngineId } from "../db/schema";
import {
  summarizeRunUsageEvents,
  type RunUsageBreakdown,
  type UsageEventRow,
} from "./usage-events";

export const MAX_TASK_LIMIT = 500;

export interface TaskRunRow {
  readonly id: string;
  readonly threadId: string;
  readonly engine: string;
  readonly model: string;
  readonly status: string;
  readonly createdAt: Date;
}

export interface TaskUsageEventRow extends UsageEventRow {
  readonly runId: string;
}

export interface TaskRunTokenSummary {
  readonly runId: string;
  readonly threadId: string;
  readonly engine: string;
  readonly model: string;
  readonly status: string;
  readonly usage: RunUsageBreakdown;
  readonly settledCostUsd: number | null;
}

export interface TaskTokenUsageSummary {
  readonly threadId: string;
  readonly runCount: number;
  readonly snapshotOnlyRuns: number;
  readonly engines: readonly string[];
  readonly models: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly settledCostUsd: number | null;
  readonly malformedEvents: number;
  readonly runs: readonly TaskRunTokenSummary[];
}

export interface TaskTokenCohortSummary {
  readonly threadCount: number;
  readonly totalRuns: number;
  readonly snapshotOnlyRuns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly medianTokensPerTask: number;
  readonly p95TokensPerTask: number;
  readonly avgTokensPerRun: number;
  readonly totalCostUsd: number | null;
}

export interface TaskTokenUsageReport {
  readonly cohort: TaskTokenCohortSummary;
  readonly tasks: readonly TaskTokenUsageSummary[];
}

export interface MeasureTaskTokenUsageOptions {
  readonly limit?: number;
  readonly sinceHours?: number;
  readonly orgId?: string;
  readonly threadId?: string;
  readonly engine?: string;
}

export function cacheHitRate(cacheReadTokens: number, inputTokens: number): number | null {
  const denominator = inputTokens + cacheReadTokens;
  return denominator > 0 ? Math.min(1, Math.max(0, cacheReadTokens / denominator)) : null;
}

export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0]!;
  const rank = p * (sortedValues.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sortedValues[low]!;
  return sortedValues[low]! + (sortedValues[high]! - sortedValues[low]!) * (rank - low);
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

/** Aggregate runs and provider usage events into per-thread ("per task") summaries. */
export function aggregateTaskTokenUsage(
  runRows: readonly TaskRunRow[],
  eventRows: readonly TaskUsageEventRow[],
  settledCostByRunId: ReadonlyMap<string, number> = new Map(),
): TaskTokenUsageSummary[] {
  const eventsByRun = groupBy(eventRows, (event) => event.runId);
  const runsByThread = groupBy(runRows, (run) => run.threadId);
  const tasks: TaskTokenUsageSummary[] = [];

  for (const [threadId, threadRuns] of runsByThread.entries()) {
    let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
    let reasoningTokens = 0, totalTokens = 0, snapshotOnlyRuns = 0, malformedEvents = 0;
    let settledCostSum = 0, hasSettledCost = false;
    const engines = new Set<string>();
    const models = new Set<string>();
    const runSummaries: TaskRunTokenSummary[] = [];

    for (const run of threadRuns) {
      engines.add(run.engine);
      models.add(run.model);
      const usage = summarizeRunUsageEvents(run.id, eventsByRun.get(run.id) ?? []);
      const settledCostUsd = settledCostByRunId.get(run.id) ?? null;
      if (settledCostUsd !== null) {
        settledCostSum += settledCostUsd;
        hasSettledCost = true;
      }
      if (usage.accountingMode === "context_snapshot") snapshotOnlyRuns += 1;
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      cacheReadTokens += usage.cacheReadTokens;
      cacheWriteTokens += usage.cacheWriteTokens;
      reasoningTokens += usage.reasoningTokens;
      totalTokens += usage.totalTokens;
      malformedEvents += usage.malformedEvents;
      runSummaries.push({
        runId: run.id, threadId: run.threadId, engine: run.engine,
        model: run.model, status: run.status, usage, settledCostUsd,
      });
    }

    tasks.push({
      threadId,
      runCount: threadRuns.length,
      snapshotOnlyRuns,
      engines: [...engines].sort(),
      models: [...models].sort(),
      inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
      cacheHitRate: cacheHitRate(cacheReadTokens, inputTokens),
      settledCostUsd: hasSettledCost ? settledCostSum : null,
      malformedEvents,
      runs: runSummaries,
    });
  }
  return tasks;
}

/** Roll up per-task summaries into one cohort summary with median and p95. */
export function summarizeTaskTokenCohort(
  tasks: readonly TaskTokenUsageSummary[],
): TaskTokenCohortSummary {
  let totalRuns = 0, snapshotOnlyRuns = 0, inputTokens = 0, outputTokens = 0;
  let cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0, totalTokens = 0;
  let totalCostSum = 0, hasCost = false;
  const totalsPerTask: number[] = [];

  for (const task of tasks) {
    totalRuns += task.runCount;
    snapshotOnlyRuns += task.snapshotOnlyRuns;
    inputTokens += task.inputTokens;
    outputTokens += task.outputTokens;
    cacheReadTokens += task.cacheReadTokens;
    cacheWriteTokens += task.cacheWriteTokens;
    reasoningTokens += task.reasoningTokens;
    totalTokens += task.totalTokens;
    totalsPerTask.push(task.totalTokens);
    if (task.settledCostUsd !== null) {
      totalCostSum += task.settledCostUsd;
      hasCost = true;
    }
  }

  totalsPerTask.sort((a, b) => a - b);
  const measuredRuns = totalRuns - snapshotOnlyRuns;
  return {
    threadCount: tasks.length,
    totalRuns, snapshotOnlyRuns,
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens,
    cacheHitRate: cacheHitRate(cacheReadTokens, inputTokens),
    medianTokensPerTask: percentile(totalsPerTask, 0.5),
    p95TokensPerTask: percentile(totalsPerTask, 0.95),
    avgTokensPerRun: measuredRuns > 0 ? totalTokens / measuredRuns : 0,
    totalCostUsd: hasCost ? totalCostSum : null,
  };
}

function validateOptions(options: MeasureTaskTokenUsageOptions): number {
  const limit = options.limit ?? 50;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_TASK_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${MAX_TASK_LIMIT}`);
  }
  if (
    options.sinceHours !== undefined &&
    (typeof options.sinceHours !== "number" || !Number.isFinite(options.sinceHours) || options.sinceHours <= 0)
  ) {
    throw new Error("sinceHours must be a positive finite number");
  }
  if (options.engine !== undefined && !(ENGINE_IDS as readonly string[]).includes(options.engine)) {
    throw new Error(`invalid engine: ${options.engine} (expected one of: ${ENGINE_IDS.join(", ")})`);
  }
  return limit;
}

/** Query Postgres runs, usage events, and priced spend entries for recent tasks. */
export async function measureTaskTokenUsage(
  options: MeasureTaskTokenUsageOptions = {},
  exec: Executor = db,
): Promise<TaskTokenUsageReport> {
  const limit = validateOptions(options);
  const filters = [
    options.orgId !== undefined ? eq(runs.orgId, options.orgId) : undefined,
    options.threadId !== undefined ? eq(runs.threadId, options.threadId) : undefined,
    options.engine !== undefined ? eq(runs.engine, options.engine as EngineId) : undefined,
    options.sinceHours !== undefined
      ? gte(runs.createdAt, new Date(Date.now() - options.sinceHours * 3_600_000))
      : undefined,
  ];
  const whereClause = and(...filters);

  let runWhere = whereClause;
  if (options.threadId === undefined) {
    const threadRows = await exec
      .select({ threadId: runs.threadId })
      .from(runs)
      .where(whereClause)
      .groupBy(runs.threadId)
      .orderBy(desc(sql`max(${runs.createdAt})`))
      .limit(limit);
    const threadIds = threadRows.map((row) => row.threadId);
    if (threadIds.length === 0) {
      return { cohort: summarizeTaskTokenCohort([]), tasks: [] };
    }
    runWhere = and(inArray(runs.threadId, threadIds), whereClause);
  }

  const runRows = await exec
    .select({
      id: runs.id,
      threadId: runs.threadId,
      engine: runs.engine,
      model: runs.model,
      status: runs.status,
      createdAt: runs.createdAt,
    })
    .from(runs)
    .where(runWhere)
    .orderBy(desc(runs.createdAt), desc(runs.id));

  if (runRows.length === 0) {
    return { cohort: summarizeTaskTokenCohort([]), tasks: [] };
  }

  const runIds = runRows.map((row) => row.id);
  const [eventRows, spendRows] = await Promise.all([
    exec
      .select({
        id: providerEvents.id,
        runId: providerEvents.runId,
        provider: providerEvents.provider,
        eventType: providerEvents.eventType,
        nativeCallId: providerEvents.nativeCallId,
        payload: providerEvents.payload,
      })
      .from(providerEvents)
      .where(
        and(
          inArray(providerEvents.runId, runIds),
          or(
            eq(providerEvents.eventType, "part.step-finish"),
            like(providerEvents.eventType, "t3.activity.%"),
          ),
        ),
      )
      .orderBy(asc(providerEvents.seq), asc(providerEvents.id)),
    exec
      .select({
        chargeKey: spendEntries.chargeKey,
        costUsd: spendEntries.costUsd,
      })
      .from(spendEntries)
      .where(and(inArray(spendEntries.chargeKey, runIds), ne(spendEntries.source, "unpriced"))),
  ]);

  const settledCostByRunId = new Map(spendRows.map((row) => [row.chargeKey, row.costUsd]));
  const tasks = aggregateTaskTokenUsage(runRows, eventRows, settledCostByRunId);
  return { cohort: summarizeTaskTokenCohort(tasks), tasks };
}
