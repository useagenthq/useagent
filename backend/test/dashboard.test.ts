import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { db } from "../src/db/client";
import { dashboardTimezone } from "../src/dashboard/timezone";
import { runs } from "../src/db/schema";
import { createOrgSession, json, type OrgSession } from "./helpers";

const RUNS = 1_005;
let session: OrgSession;
let zonedSession: OrgSession | undefined;

function localFields(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at);
  const number = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return {
    year: number("year"),
    month: number("month"),
    day: number("day"),
    hour: number("hour"),
    minute: number("minute"),
  };
}

function localInstant(
  timeZone: string,
  fields: Pick<ReturnType<typeof localFields>, "year" | "month" | "day"> & {
    hour?: number;
    minute?: number;
  },
): Date {
  const target = Date.UTC(
    fields.year,
    fields.month - 1,
    fields.day,
    fields.hour ?? 0,
    fields.minute ?? 0,
  );
  let instant = target;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const shown = localFields(new Date(instant), timeZone);
    const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
    instant += target - shownAsUtc;
  }
  return new Date(instant);
}

function dateKey(fields: Pick<ReturnType<typeof localFields>, "year" | "month" | "day">) {
  return `${fields.year}-${String(fields.month).padStart(2, "0")}-${String(fields.day).padStart(2, "0")}`;
}

beforeAll(async () => {
  session = await createOrgSession("dashboard-summary");
  for (let offset = 0; offset < RUNS; offset += 100) {
    const settledAt = new Date();
    await db.insert(runs).values(
      Array.from({ length: Math.min(100, RUNS - offset) }, () => {
        const id = crypto.randomUUID();
        return {
          id,
          orgId: session.orgId,
          prompt: "dashboard aggregate fixture",
          model: "mock",
          engine: "mock" as const,
          status: "completed" as const,
          threadId: id,
          settledAt,
        };
      }),
    );
  }
  const internalId = crypto.randomUUID();
  await db.insert(runs).values({
    id: internalId,
    orgId: session.orgId,
    prompt: "internal dashboard fixture",
    model: "mock",
    engine: "mock",
    status: "completed",
    threadId: internalId,
    origin: "internal:canary",
    settledAt: new Date(),
  });
});

afterAll(async () => {
  await db.delete(runs).where(eq(runs.orgId, session.orgId));
  if (zonedSession) await db.delete(runs).where(eq(runs.orgId, zonedSession.orgId));
});

test("dashboard summary returns uncapped, UTC-stable organization aggregates", async () => {
  const result = await json<{
    stats: { total: number; completed: number; completed_today: number };
    counts: { skills: number; knowledge: number };
    daily: Array<{ key: string; label: string; completed: number }>;
    weekly: Array<{ key: string; label: string; runs: number }>;
    settlement_history_from: string | null;
    timezone: string;
  }>("/api/dashboard/summary", { cookies: session.cookies });

  expect(result.status).toBe(200);
  expect(result.body.stats.total).toBe(RUNS);
  expect(result.body.stats.completed).toBe(RUNS);
  expect(result.body.stats.completed_today).toBe(RUNS);
  expect(result.body.counts).toEqual({ skills: 0, knowledge: 0 });
  expect(result.body.daily).toHaveLength(14);
  expect(result.body.daily.at(-1)?.completed).toBe(RUNS);
  expect(result.body.weekly).toHaveLength(8);
  expect(result.body.weekly.at(-1)?.runs).toBe(RUNS);
  expect(Date.parse(result.body.settlement_history_from ?? "")).toBeFinite();
  expect(result.body.timezone).toBe("UTC");

  await db
    .update(runs)
    .set({ updatedAt: new Date("2099-01-01T00:00:00.000Z") })
    .where(eq(runs.orgId, session.orgId));
  const afterMetadataUpdate = await json<typeof result.body>("/api/dashboard/summary", {
    cookies: session.cookies,
  });
  expect(afterMetadataUpdate.body.stats.completed_today).toBe(RUNS);
  expect(afterMetadataUpdate.body.daily.at(-1)?.completed).toBe(RUNS);
});

test("dashboard summary uses the member's zone for local days and Monday weeks", async () => {
  zonedSession = await createOrgSession("dashboard-summary-zone");
  // The route counts from the database clock, so the fixture does too.
  const [clock] = (await db.execute(
    sql`select (extract(epoch from now()) * 1000)::float8 as ms`,
  )) as unknown as Array<{ ms: number }>;
  const now = new Date(Number(clock!.ms));
  expect(Number.isFinite(now.getTime())).toBe(true);
  const kiritimati = localFields(now, "Pacific/Kiritimati");
  const timeZone = kiritimati.hour >= 2 && kiritimati.hour <= 22
    ? "Pacific/Kiritimati"
    : "America/Los_Angeles";
  const today = localFields(now, timeZone);
  const midnight = localInstant(timeZone, { year: today.year, month: today.month, day: today.day });
  const calendarDay = new Date(Date.UTC(today.year, today.month - 1, today.day));
  const daysSinceMonday = (calendarDay.getUTCDay() + 6) % 7;
  calendarDay.setUTCDate(calendarDay.getUTCDate() - daysSinceMonday);
  const monday = {
    year: calendarDay.getUTCFullYear(),
    month: calendarDay.getUTCMonth() + 1,
    day: calendarDay.getUTCDate(),
  };
  const mondayMidnight = localInstant(timeZone, monday);
  const beforeId = crypto.randomUUID();
  const afterId = crypto.randomUUID();
  await db.insert(runs).values([
    {
      id: beforeId,
      orgId: zonedSession.orgId,
      prompt: "before local boundaries",
      model: "mock",
      engine: "mock",
      status: "completed",
      threadId: beforeId,
      createdAt: new Date(mondayMidnight.getTime() - 60_000),
      settledAt: new Date(midnight.getTime() - 60_000),
    },
    {
      id: afterId,
      orgId: zonedSession.orgId,
      prompt: "after local boundaries",
      model: "mock",
      engine: "mock",
      status: "completed",
      threadId: afterId,
      createdAt: new Date(mondayMidnight.getTime() + 60_000),
      settledAt: new Date(midnight.getTime() + 60_000),
    },
  ]);

  const result = await json<{
    stats: { completed_today: number };
    daily: Array<{ key: string; completed: number }>;
    weekly: Array<{ key: string; runs: number }>;
    timezone: string;
  }>(`/api/dashboard/summary?tz=${encodeURIComponent(timeZone)}`, {
    cookies: zonedSession.cookies,
  });

  expect(result.status).toBe(200);
  expect(result.body.timezone).toBe(timeZone);
  expect(result.body.stats.completed_today).toBe(1);
  expect(result.body.daily.at(-1)).toMatchObject({ key: dateKey(today), completed: 1 });
  expect(result.body.daily.at(-2)?.completed).toBe(1);
  expect(result.body.weekly.at(-1)).toMatchObject({ key: dateKey(monday), runs: 1 });
  expect(result.body.weekly.at(-2)?.runs).toBe(1);
  expect(result.body.timezone).toBe(timeZone);
});

test("dashboard summary rejects invalid timezone names with a plain error", async () => {
  const invalid = await json<{ error: string }>("/api/dashboard/summary?tz=Mars%2FOlympus", {
    cookies: session.cookies,
  });

  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toBe("timezone must be a valid IANA name");
});

test("dashboard summary refuses a zone the database does not know", async () => {
  // US/Pacific-New passes the Intl and Area/Location checks but left the tz database in 2020,
  // so PostgreSQL has no such zone; the route answers 400 instead of failing the query.
  expect(dashboardTimezone("US/Pacific-New")).toBe("US/Pacific-New");
  const [known] = (await db.execute(
    sql`select count(*)::int as n from pg_timezone_names where name = ${"US/Pacific-New"}`,
  )) as unknown as Array<{ n: number }>;
  expect(Number(known!.n)).toBe(0);
  const unknown = await json<{ error: string }>("/api/dashboard/summary?tz=US%2FPacific-New", {
    cookies: session.cookies,
  });

  expect(unknown.status).toBe(400);
  expect(unknown.body.error).toBe("timezone must be a valid IANA name");
});

test("dashboard summary canonicalizes UTC aliases", async () => {
  const result = await json<{ timezone: string }>("/api/dashboard/summary?tz=Etc%2FUTC", {
    cookies: session.cookies,
  });

  expect(result.status).toBe(200);
  expect(result.body.timezone).toBe("UTC");
});

test("dashboard summary rejects abbreviation timezone names", async () => {
  const result = await json<{ error: string }>("/api/dashboard/summary?tz=CET", {
    cookies: session.cookies,
  });

  expect(result.status).toBe(400);
  expect(result.body.error).toBe("timezone must be a valid IANA name");
});

test("dashboard summary rejects fixed offset timezone strings", async () => {
  const result = await json<{ error: string }>("/api/dashboard/summary?tz=%2B05%3A30", {
    cookies: session.cookies,
  });

  expect(result.status).toBe(400);
  expect(result.body.error).toBe("timezone must be a valid IANA name");
});

test("dashboard summary returns the canonical name for an alias", async () => {
  const result = await json<{ timezone: string }>("/api/dashboard/summary?tz=Asia%2FCalcutta", {
    cookies: session.cookies,
  });

  expect(result.status).toBe(200);
  expect(result.body.timezone).toBe("Asia/Calcutta");
});
