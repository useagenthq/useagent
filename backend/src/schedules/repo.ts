import { and, desc, eq, getTableColumns, not, sql } from "drizzle-orm";
import { db, type Executor } from "../db/client";
import { encodeListCursor, type ListCursor } from "../db/list-cursor";
import {
  runs,
  scheduleFirings,
  schedules,
  type AutomationJson,
  type EngineId,
  type ScheduleTrigger,
} from "../db/schema";
import { notInOrg } from "../provider-connections/repo";
import { nextOccurrence } from "./cron";

// ---------------------------------------------------------------------------
// API serialization — snake_case wire contract, matching the runs/skills style.
// ---------------------------------------------------------------------------

export type ScheduleRecord = typeof schedules.$inferSelect;

const ownerGone = notInOrg(schedules.orgId, schedules.userId);
/** A schedule as it stands: every firing runs as its owner, so once they have left the workspace
 *  (`ownerGone`) it starts nothing, and stays as it is for the day they are invited again. */
export const SCHEDULE_STATE = { ...getTableColumns(schedules), ownerGone: ownerGone.mapWith(Boolean) };
export type ScheduleState = ScheduleRecord & { readonly ownerGone: boolean };

/** Why such a schedule does not run, in the words its card shows. */
const OWNER_GONE = "Its owner is no longer a member of this workspace, so it does not run.";
export const lastResult = (s: Pick<ScheduleState, "ownerGone">): string | null => (s.ownerGone ? OWNER_GONE : null);

export interface ApiSchedule {
  id: string;
  org_id: string;
  /** Creator identity — the user who created the schedule (its firing actor). */
  user_id: string | null;
  name: string;
  cron: string;
  /** IANA timezone the cron runs in. */
  timezone: string;
  prompt: string;
  engine: EngineId;
  model: string;
  skill_id: string | null;
  skill_version: number | null;
  skill_content_hash: string | null;
  repos: string[];
  tags: string[];
  delivery: AutomationJson | null;
  notifications: AutomationJson | null;
  run_actor_id: string | null;
  concurrency: AutomationJson | null;
  queue: AutomationJson | null;
  cost_limits: AutomationJson | null;
  frequency_limits: AutomationJson | null;
  approval_policy: AutomationJson | null;
  enablement_policy: AutomationJson | null;
  enabled: boolean;
  /** The cron loop's last tick for this schedule (its same-minute guard). */
  last_fired_at: string | null;
  /** The next run: the minute the scheduler fires it next (nextRunAt), in the
   *  schedule's timezone. Null while disabled, when the cron names no date, or
   *  when its owner has left the workspace. */
  next_due_at: string | null;
  /** When it last actually ran, by any trigger (cron or Run now): the newest
   *  firing in the log, falling back to last_fired_at. What a card shows. */
  last_run_at: string | null;
  /** Why it does not run although nobody paused it, in plain words; null while nothing is in its way. */
  last_result: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApiFiring {
  id: string;
  schedule_id: string;
  run_id: string;
  fired_at: string;
  trigger: ScheduleTrigger;
  /** "queued" until the run settles, then the run's terminal status. */
  status: string;
  /** Live run status/summary, joined from the runs log. Null if the run is gone. */
  run_status: string | null;
  run_summary: string | null;
}

const MINUTE_MS = 60_000;

/** The tick already fired `s` in the minute `now` falls in (its same-minute
 *  guard): last_fired_at lies in that very minute, not a later one. */
export function firedThisMinute(s: Pick<ScheduleRecord, "lastFiredAt">, now: Date): boolean {
  return s.lastFiredAt !== null && Math.floor(s.lastFiredAt.getTime() / MINUTE_MS) === Math.floor(now.getTime() / MINUTE_MS);
}

/**
 * When the scheduler fires `s` next: its first occurrence (cron.ts
 * nextOccurrence) from the start of the minute `now` falls in, or from the next
 * minute once the tick fired it in this one. Null while disabled, and once its
 * owner has left the workspace. The tick fires
 * a schedule in a minute that is an occurrence (cron.ts isOccurrence, the same
 * rule) unless it fired it there already, so the two cannot disagree.
 */
export function nextRunAt(
  s: Pick<ScheduleRecord, "cron" | "timezone" | "enabled" | "lastFiredAt"> & Partial<Pick<ScheduleState, "ownerGone">>,
  now: Date,
): Date | null {
  if (!s.enabled || s.ownerGone) return null;
  const minute = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
  return nextOccurrence(s.cron, s.timezone, new Date(firedThisMinute(s, now) ? minute + MINUTE_MS : minute));
}

function toSchedule(s: ScheduleState, lastRunAt: Date | null = s.lastFiredAt): ApiSchedule {
  return {
    id: s.id,
    org_id: s.orgId,
    user_id: s.userId,
    name: s.name,
    cron: s.cron,
    timezone: s.timezone,
    prompt: s.prompt,
    engine: s.engine,
    model: s.model,
    skill_id: s.skillId,
    skill_version: s.skillVersion,
    skill_content_hash: s.skillContentHash,
    repos: s.repos,
    tags: s.tags,
    delivery: s.delivery,
    notifications: s.notifications,
    run_actor_id: s.runActorId,
    concurrency: s.concurrency,
    queue: s.queue,
    cost_limits: s.costLimits,
    frequency_limits: s.frequencyLimits,
    approval_policy: s.approvalPolicy,
    enablement_policy: s.enablementPolicy,
    enabled: s.enabled,
    last_fired_at: s.lastFiredAt ? s.lastFiredAt.toISOString() : null,
    next_due_at: nextRunAt(s, new Date())?.toISOString() ?? null,
    last_run_at: (lastRunAt ?? s.lastFiredAt)?.toISOString() ?? null,
    last_result: lastResult(s),
    created_at: s.createdAt.toISOString(),
    updated_at: s.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export async function listSchedules(orgId: string): Promise<ApiSchedule[]> {
  // The newest firing of ANY trigger: a manual Run now records a firing but
  // never stamps last_fired_at (that is the cron loop's guard), so the list
  // reads the log rather than the guard.
  // Written with explicit aliases: inside a select-list subquery drizzle renders
  // column refs unqualified, so `schedules.id` would resolve to the firing's own id.
  const lastRunAt = sql<Date | null>`(
    select max(f.fired_at) from schedule_firings f where f.schedule_id = schedules.id
  )`.mapWith(scheduleFirings.firedAt);
  const rows = await db
    .select({ schedule: SCHEDULE_STATE, lastRunAt })
    .from(schedules)
    .where(eq(schedules.orgId, orgId))
    .orderBy(desc(schedules.createdAt), desc(schedules.id));
  return rows.map((row) => toSchedule(row.schedule, row.lastRunAt));
}

/** Org-scoped fetch — a cross-org (or missing) id resolves to null (→ 404). */
export async function getScheduleForOrg(
  orgId: string,
  id: string,
): Promise<ScheduleState | null> {
  const [row] = await db
    .select(SCHEDULE_STATE)
    .from(schedules)
    .where(and(eq(schedules.id, id), eq(schedules.orgId, orgId)))
    .limit(1);
  return row ?? null;
}

export async function createSchedule(input: {
  orgId: string;
  userId: string | null;
  name: string;
  cron: string;
  timezone: string;
  prompt: string;
  engine: EngineId;
  model: string;
  skillId: string | null;
  skillVersion: number | null;
  skillContentHash: string | null;
  repos: string[];
  tags: string[];
  delivery: AutomationJson | null;
  notifications: AutomationJson | null;
  runActorId: string | null;
  concurrency: AutomationJson | null;
  queue: AutomationJson | null;
  costLimits: AutomationJson | null;
  frequencyLimits: AutomationJson | null;
  approvalPolicy: AutomationJson | null;
  enablementPolicy: AutomationJson | null;
}): Promise<ApiSchedule> {
  const [row] = await db
    .insert(schedules)
    .values({
      orgId: input.orgId,
      userId: input.userId,
      name: input.name,
      cron: input.cron,
      timezone: input.timezone,
      prompt: input.prompt,
      engine: input.engine,
      model: input.model,
      skillId: input.skillId,
      skillVersion: input.skillVersion,
      skillContentHash: input.skillContentHash,
      repos: input.repos,
      tags: input.tags,
      delivery: input.delivery,
      notifications: input.notifications,
      runActorId: input.runActorId,
      concurrency: input.concurrency,
      queue: input.queue,
      costLimits: input.costLimits,
      frequencyLimits: input.frequencyLimits,
      approvalPolicy: input.approvalPolicy,
      enablementPolicy: input.enablementPolicy,
      // enabled defaults FALSE at the column — never auto-fire on create.
    })
    .returning(SCHEDULE_STATE);
  return toSchedule(row!);
}

export async function updateSchedule(
  orgId: string,
  id: string,
  patch: Partial<
    Pick<
      typeof schedules.$inferInsert,
      | "name"
      | "cron"
      | "timezone"
      | "prompt"
      | "engine"
      | "model"
      | "skillId"
      | "skillVersion"
      | "skillContentHash"
      | "repos"
      | "tags"
      | "delivery"
      | "notifications"
      | "runActorId"
      | "concurrency"
      | "queue"
      | "costLimits"
      | "frequencyLimits"
      | "approvalPolicy"
      | "enablementPolicy"
      | "enabled"
    >
  >,
): Promise<ApiSchedule | null> {
  const [row] = await db
    .update(schedules)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(schedules.id, id), eq(schedules.orgId, orgId)))
    .returning(SCHEDULE_STATE);
  return row ? toSchedule(row) : null;
}

export async function deleteSchedule(orgId: string, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const schedule = await tx
      .select({ id: schedules.id })
      .from(schedules)
      .where(and(eq(schedules.id, id), eq(schedules.orgId, orgId)))
      .limit(1);
    if (!schedule[0]) return false;
    await tx.delete(scheduleFirings).where(eq(scheduleFirings.scheduleId, id));
    const deleted = await tx
      .delete(schedules)
      .where(and(eq(schedules.id, id), eq(schedules.orgId, orgId)))
      .returning({ id: schedules.id });
    return deleted.length > 0;
  });
}

/** Enabled schedules across ALL orgs — the scheduler loop's tick query. One whose
 *  owner has left the workspace is never due: the command door would refuse it. */
export async function listEnabledSchedules(): Promise<ScheduleRecord[]> {
  return db.select().from(schedules).where(and(eq(schedules.enabled, true), not(ownerGone)));
}

/** The schedule whose firing created `runId`, or null for a non-automation run.
 *  Takes an Executor so run finalization can resolve it inside its transaction
 *  (Slack delivery of the terminal summary enqueues atomically with terminal). */
export async function findScheduleForRun(
  runId: string,
  exec: Executor = db,
): Promise<ScheduleRecord | null> {
  const [row] = await exec
    .select({ schedule: schedules })
    .from(scheduleFirings)
    .innerJoin(schedules, eq(scheduleFirings.scheduleId, schedules.id))
    .where(eq(scheduleFirings.runId, runId))
    .limit(1);
  return row?.schedule ?? null;
}

/** Stamp the last-fired minute so the loop won't re-fire within the same minute. */
export async function markFired(id: string, firedAt: Date): Promise<void> {
  await db
    .update(schedules)
    .set({ lastFiredAt: firedAt })
    .where(eq(schedules.id, id));
}

// ---------------------------------------------------------------------------
// Firings — one row per occurrence, recorded as "queued" and stamped with the
// run's terminal status when it settles; the reader still joins the runs log
// for the live status and summary in between.
// ---------------------------------------------------------------------------

export async function recordFiring(input: {
  scheduleId: string;
  runId: string;
  trigger: ScheduleTrigger;
  /** Deterministic per-occurrence key (see fire.ts `firingKey`). Its UNIQUE
   *  index makes a retry after a crash-before-record a no-op instead of a dup. */
  idempotencyKey: string;
}): Promise<boolean> {
  const inserted = await db
    .insert(scheduleFirings)
    .values({
      scheduleId: input.scheduleId,
      runId: input.runId,
      trigger: input.trigger,
      idempotencyKey: input.idempotencyKey,
      // The run is 'queued' the instant it is created; the reader joins for live status.
      status: "queued",
    })
    .onConflictDoNothing({ target: scheduleFirings.idempotencyKey })
    .returning({ id: scheduleFirings.id });
  return inserted.length === 1;
}

/** The fired run settled: stamp the firing row with its terminal status. Takes an
 *  Executor so run finalization records it in the same transaction as the run. */
export async function settleFiring(
  runId: string,
  status: "completed" | "failed",
  exec: Executor = db,
): Promise<void> {
  await exec
    .update(scheduleFirings)
    .set({ status })
    .where(eq(scheduleFirings.runId, runId));
}

/** The columns a history row reads: the firing, and its run's live status. */
const FIRING_COLUMNS = {
  id: scheduleFirings.id,
  scheduleId: scheduleFirings.scheduleId,
  runId: scheduleFirings.runId,
  firedAt: scheduleFirings.firedAt,
  trigger: scheduleFirings.trigger,
  status: scheduleFirings.status,
  runStatus: runs.status,
  runSummary: runs.summary,
};

function toApiFiring(r: {
  id: string;
  scheduleId: string;
  runId: string;
  firedAt: Date;
  trigger: ScheduleTrigger;
  status: string;
  runStatus: string | null;
  runSummary: string | null;
}): ApiFiring {
  return {
    id: r.id,
    schedule_id: r.scheduleId,
    run_id: r.runId,
    fired_at: r.firedAt.toISOString(),
    trigger: r.trigger,
    status: r.status,
    run_status: r.runStatus ?? null,
    run_summary: r.runSummary ?? null,
  };
}

/** A schedule's whole firing history, newest first, enriched with the run's
 *  live status. The history routes read it a page at a time
 *  ({@link listFiringPage}). */
export async function listFirings(scheduleId: string): Promise<ApiFiring[]> {
  const rows = await db
    .select(FIRING_COLUMNS)
    .from(scheduleFirings)
    .leftJoin(runs, eq(scheduleFirings.runId, runs.id))
    .where(eq(scheduleFirings.scheduleId, scheduleId))
    .orderBy(desc(scheduleFirings.firedAt), desc(scheduleFirings.id));
  return rows.map(toApiFiring);
}

export const FIRING_PAGE_DEFAULT = 50;
export const FIRING_PAGE_MAX = 200;

export interface FiringPage {
  readonly firings: ApiFiring[];
  /** Pass back as `cursor` for the older firings; null on the last page. */
  readonly nextCursor: string | null;
}

/**
 * One page of a schedule's firing history, newest first with the id breaking
 * ties, starting after `cursor` (a firing older than every row already shown).
 * A keyset page along `idx_firings_schedule`, so a page reads a page's worth of
 * firings however many the automation has; one extra row is read to know
 * whether an older page follows.
 */
export async function listFiringPage(
  scheduleId: string,
  page: { readonly limit: number; readonly cursor: ListCursor | null },
): Promise<FiringPage> {
  const limit = Math.min(FIRING_PAGE_MAX, Math.max(1, Math.trunc(page.limit)));
  const filters = [eq(scheduleFirings.scheduleId, scheduleId)];
  if (page.cursor) {
    filters.push(
      sql`(${scheduleFirings.firedAt}, ${scheduleFirings.id}) < (${page.cursor.createdAt}::timestamptz, ${page.cursor.id}::uuid)`,
    );
  }
  const rows = await db
    .select({ ...FIRING_COLUMNS, cursorFiredAt: sql<string>`${scheduleFirings.firedAt}::text` })
    .from(scheduleFirings)
    .leftJoin(runs, eq(scheduleFirings.runId, runs.id))
    .where(and(...filters))
    .orderBy(desc(scheduleFirings.firedAt), desc(scheduleFirings.id))
    .limit(limit + 1);
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    firings: shown.map(toApiFiring),
    nextCursor: rows.length > limit && last ? encodeListCursor({ createdAt: last.cursorFiredAt, id: last.id }) : null,
  };
}
