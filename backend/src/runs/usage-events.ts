// ---------------------------------------------------------------------------
// Canonical provider-event usage parser shared by spend settlement (`spend.ts`)
// and per-task token reporting (`token-usage.ts`). Keeping one parser ensures
// pricing and analytics read the exact same provider frames and deduplication
// rules across OpenCode, Pi, chat, and the t3 runtime lane.
// ---------------------------------------------------------------------------

/** The most one charge or one account may carry: well inside numeric(14,6). */
export const SPEND_CHARGE_MAX_USD = 1_000_000;

/** The token column is a Postgres integer; a count past it is clamped. */
export const SPEND_TOKENS_MAX = 2_147_483_647;

export type RunUsageAccountingMode = "per_call" | "context_snapshot" | "mixed" | "none";

export interface UsageEventRow {
  readonly id: string;
  readonly provider: string;
  readonly eventType: string;
  readonly nativeCallId: string | null;
  readonly payload: string | null;
}

export interface TokenParts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

export interface RunContextSnapshot extends TokenParts {
  readonly frames: number;
  readonly contextWindow: number | null;
}

export interface RunUsageBreakdown extends TokenParts {
  readonly cost: number;
  readonly priced: boolean;
  readonly settled: boolean;
  readonly accountingMode: RunUsageAccountingMode;
  readonly malformedEvents: number;
  readonly snapshot: RunContextSnapshot | null;
}

interface ParsedTokenFigure extends TokenParts {
  readonly cost: number | null;
}

const ZERO_PARTS: TokenParts = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
};

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export const boundedTokens = (value: number): number =>
  Math.min(SPEND_TOKENS_MAX, Math.max(0, Math.round(value)));

/** A charge figure a run may carry; anything else is logged and clamped, never
 *  subtracted, never allowed to roll a settlement back. */
export function boundedCost(value: number | null, context: string): number | null {
  if (value === null) return null;
  if (value < 0 || value > SPEND_CHARGE_MAX_USD) {
    console.warn(`[spend] ${context}: cost ${value} is outside [0, ${SPEND_CHARGE_MAX_USD}]; clamped`);
    return Math.min(Math.max(value, 0), SPEND_CHARGE_MAX_USD);
  }
  return value;
}

/** Extract token breakdown from either stored grammar: `part.step-finish`
 *  (`tokens.{input,output,reasoning,cache.{read,write},total}`) or runtime
 *  typed usage (`inputTokens`, `outputTokens`, `reasoningOutputTokens`,
 *  `cachedInputTokens`/`cacheReadTokens`, `cacheWriteInputTokens`/`cacheWriteTokens`,
 *  `totalTokens`). */
function parseUsageTokenParts(usage: Record<string, unknown> | null): TokenParts {
  if (!usage) return ZERO_PARTS;
  const tokens = record(usage.tokens);
  if (tokens) {
    const cache = record(tokens.cache);
    const input = boundedTokens(finite(tokens.input) ?? 0);
    const output = boundedTokens(finite(tokens.output) ?? 0);
    const cacheRead = boundedTokens(finite(cache?.read) ?? 0);
    const cacheWrite = boundedTokens(finite(cache?.write) ?? 0);
    const reasoning = boundedTokens(finite(tokens.reasoning) ?? 0);
    const explicitTotal = finite(tokens.total);
    const total = boundedTokens(
      explicitTotal ??
        (finite(tokens.input) ?? 0) +
          (finite(tokens.output) ?? 0) +
          (finite(cache?.read) ?? 0) +
          (finite(cache?.write) ?? 0) +
          (finite(tokens.reasoning) ?? 0),
    );
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
      totalTokens: total,
    };
  }
  const input = boundedTokens(finite(usage.inputTokens) ?? 0);
  const output = boundedTokens(finite(usage.outputTokens) ?? 0);
  const reasoning = boundedTokens(finite(usage.reasoningOutputTokens) ?? 0);
  const cacheRead = boundedTokens(
    finite(usage.cachedInputTokens) ?? finite(usage.cacheReadTokens) ?? 0,
  );
  const cacheWrite = boundedTokens(
    finite(usage.cacheWriteInputTokens) ?? finite(usage.cacheWriteTokens) ?? 0,
  );
  const explicitTotal = finite(usage.totalTokens);
  const total = boundedTokens(
    explicitTotal ??
      (finite(usage.inputTokens) ?? 0) +
        (finite(usage.outputTokens) ?? 0) +
        (finite(usage.reasoningOutputTokens) ?? 0) +
        (finite(usage.cachedInputTokens) ?? finite(usage.cacheReadTokens) ?? 0) +
        (finite(usage.cacheWriteInputTokens) ?? finite(usage.cacheWriteTokens) ?? 0),
  );
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
    totalTokens: total,
  };
}

function hasAnyTokens(parts: TokenParts): boolean {
  return (
    parts.inputTokens > 0 ||
    parts.outputTokens > 0 ||
    parts.cacheReadTokens > 0 ||
    parts.cacheWriteTokens > 0 ||
    parts.reasoningTokens > 0 ||
    parts.totalTokens > 0
  );
}

/** Extract usage and cost from a stored runtime activity (`t3.activity.*`),
 *  checking the exact container nesting order emitted by the runtime lane. */
function runtimeActivityFigure(stored: Record<string, unknown>): ParsedTokenFigure | null {
  const payload = record(stored.payload);
  if (!payload) return null;
  const data = record(payload.data);
  const item = record(data?.item);
  const containers = [
    record(payload.state),
    record(data?.state),
    record(item?.state),
    item,
    data,
    payload,
  ];
  let usage: Record<string, unknown> | null = null;
  for (const container of containers) {
    usage = record(container?.typedUsage) ?? record(container?.usage);
    if (usage) break;
  }
  let cost: number | null = null;
  for (const container of [usage, ...containers]) {
    cost = finite(container?.costUsd) ?? finite(container?.cost);
    if (cost !== null) break;
  }
  if (!usage && cost === null) return null;
  return { ...parseUsageTokenParts(usage), cost };
}

function mergeContextSnapshot(
  prev: RunContextSnapshot | null,
  parts: TokenParts,
  contextWindow: number | null,
): RunContextSnapshot {
  const chosen = !prev || parts.totalTokens >= prev.totalTokens ? parts : prev;
  return {
    inputTokens: chosen.inputTokens,
    outputTokens: chosen.outputTokens,
    cacheReadTokens: chosen.cacheReadTokens,
    cacheWriteTokens: chosen.cacheWriteTokens,
    reasoningTokens: chosen.reasoningTokens,
    totalTokens: chosen.totalTokens,
    frames: (prev?.frames ?? 0) + 1,
    contextWindow: contextWindow ?? prev?.contextWindow ?? null,
  };
}

/**
 * Summarize a run's `part.step-finish` and `t3.activity.*` events into one
 * canonical breakdown. Non-t3 `part.step-finish` events are summed per call.
 * `t3.activity.*` events are cumulative per call/task identity (`nativeCallId ?? id`),
 * so the largest figure per identity is taken and summed. V2 runtime `t3`
 * `part.step-finish` frames are context snapshots and kept separate from per-call
 * totals so pricing and per-call sums never double-count them.
 */
export function summarizeRunUsageEvents(
  runId: string,
  rows: readonly UsageEventRow[],
): RunUsageBreakdown {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let cost = 0;
  let priced = false;
  let settled = false;
  let hasPerCall = false;
  let malformedEvents = 0;
  let snapshot: RunContextSnapshot | null = null;
  const perIdentity = new Map<string, ParsedTokenFigure>();

  for (const row of rows) {
    let stored: Record<string, unknown> | null = null;
    try {
      stored = row.payload ? record(JSON.parse(row.payload)) : null;
    } catch {
      stored = null;
    }
    if (!stored) {
      malformedEvents += 1;
      continue;
    }
    if (row.eventType === "part.step-finish") {
      const parts = parseUsageTokenParts(stored);
      if (row.provider === "t3") {
        // V2 runtime lane stores a context-window snapshot here (revised in
        // place), not a per-call ledger. Keep it separate from per-call totals.
        const contextWindow = finite(stored.contextWindow);
        const boundedWindow = contextWindow !== null && contextWindow > 0 ? boundedTokens(contextWindow) : null;
        if (hasAnyTokens(parts) || boundedWindow !== null) {
          snapshot = mergeContextSnapshot(snapshot, parts, boundedWindow);
        }
        continue;
      }
      const bounded = boundedCost(finite(stored.cost), `run ${runId} event ${row.id}`);
      if (bounded !== null) {
        cost += bounded;
        priced = true;
      }
      if (hasAnyTokens(parts) || bounded !== null) hasPerCall = true;
      inputTokens += parts.inputTokens;
      outputTokens += parts.outputTokens;
      cacheReadTokens += parts.cacheReadTokens;
      cacheWriteTokens += parts.cacheWriteTokens;
      reasoningTokens += parts.reasoningTokens;
      totalTokens += parts.totalTokens;
      settled ||= stored.costSource === "provider_generation";
      continue;
    }
    if (!row.eventType.startsWith("t3.activity.")) continue;
    const figure = runtimeActivityFigure(stored);
    if (!figure) continue;
    const bounded = boundedCost(figure.cost, `run ${runId} event ${row.id}`);
    const identity = row.nativeCallId ?? row.id;
    const prev = perIdentity.get(identity);
    perIdentity.set(identity, {
      inputTokens: Math.max(prev?.inputTokens ?? 0, figure.inputTokens),
      outputTokens: Math.max(prev?.outputTokens ?? 0, figure.outputTokens),
      cacheReadTokens: Math.max(prev?.cacheReadTokens ?? 0, figure.cacheReadTokens),
      cacheWriteTokens: Math.max(prev?.cacheWriteTokens ?? 0, figure.cacheWriteTokens),
      reasoningTokens: Math.max(prev?.reasoningTokens ?? 0, figure.reasoningTokens),
      totalTokens: Math.max(prev?.totalTokens ?? 0, figure.totalTokens),
      cost: bounded === null ? (prev?.cost ?? null) : Math.max(prev?.cost ?? 0, bounded),
    });
  }

  for (const figure of perIdentity.values()) {
    if (figure.cost !== null) {
      cost += figure.cost;
      priced = true;
    }
    if (hasAnyTokens(figure) || figure.cost !== null) hasPerCall = true;
    inputTokens += figure.inputTokens;
    outputTokens += figure.outputTokens;
    cacheReadTokens += figure.cacheReadTokens;
    cacheWriteTokens += figure.cacheWriteTokens;
    reasoningTokens += figure.reasoningTokens;
    totalTokens += figure.totalTokens;
  }

  const accountingMode: RunUsageAccountingMode =
    hasPerCall && snapshot
      ? "mixed"
      : hasPerCall
        ? "per_call"
        : snapshot
          ? "context_snapshot"
          : "none";

  return {
    inputTokens: boundedTokens(inputTokens),
    outputTokens: boundedTokens(outputTokens),
    cacheReadTokens: boundedTokens(cacheReadTokens),
    cacheWriteTokens: boundedTokens(cacheWriteTokens),
    reasoningTokens: boundedTokens(reasoningTokens),
    totalTokens: boundedTokens(totalTokens),
    cost: Math.min(cost, SPEND_CHARGE_MAX_USD),
    priced,
    settled,
    accountingMode,
    malformedEvents,
    snapshot,
  };
}
