import { and, eq, like, or, sql } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { providerEvents, spendAccounts, spendEntries, type SpendSource } from "../db/schema";
import {
  boundedCost,
  boundedTokens,
  SPEND_CHARGE_MAX_USD,
  SPEND_TOKENS_MAX,
  summarizeRunUsageEvents,
} from "./usage-events";

export { boundedCost, SPEND_CHARGE_MAX_USD, SPEND_TOKENS_MAX };

// ---------------------------------------------------------------------------
// Spend allowance. Every organisation member may spend SPEND_ALLOWANCE_USD
// (default 50) of settled model cost. A run is charged ONCE when it settles,
// from the real cost its usage events carry; a member at or past the allowance
// is refused new runs at acceptance, and a running turn is never cut off.
// SPEND_ALLOWANCE_USD=0 turns the cap off (the ledger keeps accruing).
// ---------------------------------------------------------------------------

let ceilingWarned = false;

/** The deployment-wide allowance in USD; 0 (or an unusable value) disables the
 *  cap. An allowance above the ledger's ceiling could never be reached, since
 *  an account saturates there, so it is clamped to the ceiling and logged once
 *  (validated at boot by src/index.ts, and on every read). */
export function spendAllowanceDefaultUsd(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SPEND_ALLOWANCE_USD?.trim();
  if (raw === undefined || raw === "") return 50;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  if (parsed > SPEND_CHARGE_MAX_USD) {
    if (!ceilingWarned) {
      ceilingWarned = true;
      console.warn(
        `[spend] SPEND_ALLOWANCE_USD=${raw} is above the ${SPEND_CHARGE_MAX_USD} ceiling an account can reach; using the ceiling`,
      );
    }
    return SPEND_CHARGE_MAX_USD;
  }
  return parsed;
}

/** A member's effective allowance: the override or the default, never above
 *  the ceiling an account can reach. */
const effectiveAllowance = (override: number | null, fallback: number): number =>
  Math.min(override ?? fallback, SPEND_CHARGE_MAX_USD);

const usd = (n: number): string => `$${n.toFixed(2)}`;

export class SpendAllowanceExceededError extends Error {
  readonly code = "spend_allowance_exceeded" as const;

  constructor(readonly spent: number, readonly allowance: number) {
    super(
      `You have spent ${usd(spent)} of your ${usd(allowance)} allowance. ` +
        "New tasks are paused until it is raised.",
    );
    this.name = "SpendAllowanceExceededError";
  }

  /** The refusal every ingress answers with. */
  get body() {
    return { error: this.code, message: this.message, spent: this.spent, allowance: this.allowance };
  }
}

/**
 * Refuse new work for a member at or past the allowance. A plain read of the
 * committed figure, deliberately without a row lock or a first-touch insert:
 * the acceptance transaction already holds thread and admission locks, and a
 * lock taken here would sit in the middle of that order and could close a
 * cycle with a settling run (the ledger row is created by the first charge
 * instead). A charge that commits a moment after this read is seen by the
 * next acceptance, which is all a cap on settled spend can promise. Runs
 * without a person behind them have nothing to charge and pass.
 */
export async function assertSpendAllowance(
  orgId: string,
  userId: string | null,
  exec: Executor = db,
): Promise<void> {
  const fallback = spendAllowanceDefaultUsd();
  if (!userId || fallback <= 0) return;
  const [account] = await exec
    .select({ allowanceUsd: spendAccounts.allowanceUsd, spentUsd: spendAccounts.spentUsd })
    .from(spendAccounts)
    .where(and(eq(spendAccounts.orgId, orgId), eq(spendAccounts.userId, userId)))
    .limit(1);
  const spent = account?.spentUsd ?? 0;
  const allowance = effectiveAllowance(account?.allowanceUsd ?? null, fallback);
  if (spent >= allowance) throw new SpendAllowanceExceededError(spent, allowance);
}

// ── Reading a run's usage ───────────────────────────────────────────────────

/** One priced figure: the cost (USD) and tokens a usage record carried. */
export interface UsageFigure {
  readonly cost: number | null;
  readonly tokens: number;
}

export interface RunCharge {
  readonly cost: number;
  readonly tokens: number;
  readonly source: SpendSource;
}

/**
 * Price a settled run from the usage events it actually carries via the shared
 * provider-event usage parser (`usage-events.ts`). A run whose events carried
 * tokens but no cost is `unpriced`: there is no per-token rate table in the
 * deployment, and a guessed price would be worse than an honest zero with the
 * tokens beside it.
 */
export async function priceRunUsage(runId: string, exec: Executor = db): Promise<RunCharge> {
  const rows = await exec
    .select({
      id: providerEvents.id, provider: providerEvents.provider, eventType: providerEvents.eventType,
      nativeCallId: providerEvents.nativeCallId, payload: providerEvents.payload,
    })
    .from(providerEvents)
    .where(and(
      eq(providerEvents.runId, runId),
      or(eq(providerEvents.eventType, "part.step-finish"), like(providerEvents.eventType, "t3.activity.%")),
    ));
  const usage = summarizeRunUsageEvents(runId, rows);
  const source: SpendSource = usage.settled ? "provider_generation" : usage.priced ? "usage" : "unpriced";
  if (source === "unpriced" && usage.totalTokens > 0) {
    console.warn(`[spend] run ${runId} reported ${usage.totalTokens} tokens but no cost; charged as unpriced`);
  }
  return { cost: usage.cost, tokens: usage.totalTokens, source };
}

// ── Charging ────────────────────────────────────────────────────────────────

/**
 * Record one charge and add it to the member's account, once and together.
 * The per-charge entry is the guard: a second settlement, a replayed finalize
 * or a concurrent charge under the same key inserts nothing and charges
 * nothing. Handed the pool, it runs as one short transaction, so no reader
 * ever sees the entry without its account movement. The account upsert takes
 * the member's row lock, so a caller inside a larger transaction must make
 * this its LAST statement: a transaction that holds that lock must never go
 * on to wait for anything else.
 */
export async function chargeSpend(
  input: {
    readonly key: string;
    readonly orgId: string;
    readonly userId: string;
    readonly cost: number;
    readonly tokens: number;
    readonly source: SpendSource;
  },
  exec: Executor = db,
): Promise<boolean> {
  if (exec === db) return db.transaction((tx) => chargeSpend(input, tx));
  const cost = boundedCost(input.cost, `charge ${input.key}`) ?? 0;
  const inserted = await exec
    .insert(spendEntries)
    .values({
      chargeKey: input.key,
      orgId: input.orgId,
      userId: input.userId,
      costUsd: cost,
      tokens: Number.isFinite(input.tokens) ? boundedTokens(input.tokens) : 0,
      source: input.source,
    })
    .onConflictDoNothing()
    .returning({ chargeKey: spendEntries.chargeKey });
  if (inserted.length === 0) return false; // already charged
  await exec
    .insert(spendAccounts)
    .values({ orgId: input.orgId, userId: input.userId, spentUsd: cost, runs: 1 })
    .onConflictDoUpdate({
      target: [spendAccounts.orgId, spendAccounts.userId],
      set: {
        spentUsd: sql`least(${spendAccounts.spentUsd} + ${cost}::numeric, ${SPEND_CHARGE_MAX_USD}::numeric)`,
        runs: sql`${spendAccounts.runs} + 1`,
        updatedAt: new Date(),
      },
    });
  return true;
}

/** Charge a settled run to its member from the usage it carries. Runs without
 *  an org or a person behind them have nothing to charge. */
export async function accrueRunSpend(
  run: { readonly id: string; readonly orgId: string | null; readonly userId: string | null },
  exec: Executor,
): Promise<void> {
  if (!run.orgId || !run.userId) return;
  const charge = await priceRunUsage(run.id, exec);
  await chargeSpend({ key: run.id, orgId: run.orgId, userId: run.userId, ...charge }, exec);
}

export interface SpendSnapshot {
  readonly spent: number;
  /** Null when the cap is off. */
  readonly allowance: number | null;
  readonly runs: number;
}

/** The member's own figures. */
export async function spendSnapshot(orgId: string, userId: string | null): Promise<SpendSnapshot> {
  const fallback = spendAllowanceDefaultUsd();
  const [row] = userId
    ? await db
        .select({
          allowanceUsd: spendAccounts.allowanceUsd,
          spentUsd: spendAccounts.spentUsd,
          runs: spendAccounts.runs,
        })
        .from(spendAccounts)
        .where(and(eq(spendAccounts.orgId, orgId), eq(spendAccounts.userId, userId)))
        .limit(1)
    : [];
  return {
    spent: row?.spentUsd ?? 0,
    allowance: fallback > 0 ? effectiveAllowance(row?.allowanceUsd ?? null, fallback) : null,
    runs: row?.runs ?? 0,
  };
}
