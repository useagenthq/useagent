import { Hono } from "hono";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import {
  getScheduleForOrg,
  listFiringPage,
  listSchedules,
} from "./repo";
import {
  createScheduleForOrg,
  deleteScheduleForOrg,
  previewNextRuns,
  runScheduleNow,
  ScheduleServiceError,
  updateScheduleForOrg,
} from "./service";
import { runCreateBodyLimit } from "../runs/run-create-policy";
import { firingPageBody, firingPageRequest } from "./history-page";
import { uuidParam } from "../util/uuid-param";

export const schedulesRoutes = new Hono<AppEnv>();

schedulesRoutes.use("*", orgScope);

const scheduleId = uuidParam("id", { error: "schedule not found" });

// List all automations for the active org (newest first). The `schedules`
// envelope is retained for backward-compatible clients and resumed sessions.
schedulesRoutes.get("/", async (c) => {
  const automations = await listSchedules(c.get("orgId"));
  return c.json({ automations, schedules: automations });
});

// The next runs a cron and zone would have, before anything is saved: an
// editor's live preview, from the engine the scheduler fires by.
schedulesRoutes.get("/preview", (c) => {
  try {
    return c.json({ next_runs: previewNextRuns({ cron: c.req.query("cron"), timezone: c.req.query("timezone") }) });
  } catch (error) {
    if (error instanceof ScheduleServiceError) return c.json(error.body, error.status);
    throw error;
  }
});

// Create a schedule. `enabled` is always FALSE on create (KiroCrew's safety
// default) so a new schedule never auto-fires until explicitly enabled.
schedulesRoutes.post("/", runCreateBodyLimit, async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  try {
    const schedule = await createScheduleForOrg(
      { orgId: c.get("orgId"), userId: c.get("userId") },
      body,
    );
    return c.json(schedule, 201);
  } catch (error) {
    if (error instanceof ScheduleServiceError) return c.json(error.body, error.status);
    throw error;
  }
});

// Update a schedule (partial) — enable/disable or edit its fields.
schedulesRoutes.patch("/:id", scheduleId, runCreateBodyLimit, async (c) => {
  const id = c.req.param("id");
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  try {
    return c.json(await updateScheduleForOrg(c.get("orgId"), id, body, c.get("userId") ?? null));
  } catch (error) {
    if (error instanceof ScheduleServiceError) return c.json(error.body, error.status);
    throw error;
  }
});

// Manual fire: create a real run now and record a `manual` firing.
schedulesRoutes.post("/:id/run-now", scheduleId, async (c) => {
  const id = c.req.param("id");
  const schedule = await getScheduleForOrg(c.get("orgId"), id);
  if (!schedule) return c.json({ error: "schedule not found" }, 404);
  try {
    const runId = await runScheduleNow(schedule, c.get("userId") ?? null);
    return c.json({ run_id: runId }, 201);
  } catch (error) {
    if (error instanceof ScheduleServiceError) return c.json(error.body, error.status);
    throw error;
  }
});

// Firing history for a schedule (org-scoped), newest first, `limit` (1 to 200,
// default 50) at a time. `next_cursor` goes back as `?cursor=`, with the same
// limit, for the older firings.
schedulesRoutes.get("/:id/history", scheduleId, async (c) => {
  const id = c.req.param("id");
  const schedule = await getScheduleForOrg(c.get("orgId"), id);
  if (!schedule) return c.json({ error: "schedule not found" }, 404);
  const page = firingPageRequest(c.req.query("limit"), c.req.query("cursor"));
  if ("error" in page) return c.json({ error: page.error }, 400);
  return c.json(firingPageBody(await listFiringPage(schedule.id, page)));
});

// Delete a schedule and its firing projection rows. Runs created by old firings
// remain in the durable run log.
schedulesRoutes.delete("/:id", scheduleId, async (c) => {
  const id = c.req.param("id");
  try {
    await deleteScheduleForOrg(c.get("orgId"), id, c.get("userId") ?? null);
    return c.body(null, 204);
  } catch (error) {
    if (error instanceof ScheduleServiceError) return c.json(error.body, error.status);
    throw error;
  }
});
