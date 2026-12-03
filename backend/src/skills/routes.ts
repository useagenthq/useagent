import { idempotencyKeyRefusal, isReservedIdempotencyKey } from "../bots/handoff-keys";
import { and, desc, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db/client";
import { isUniqueViolationOf } from "../db/pg-errors";
import {
  SKILL_KINDS,
  skills,
  type SkillKind,
  type SkillSections,
} from "../db/schema";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { isUuid } from "../util/uuid";
import {
  acceptRunCommand,
  RunPromptTooLargeError,
  RunAdmissionClosedError,
  preflightRunCommandReplay,
  assertRunAdmissionOpen,
  type RunCommandIntent,
} from "../commands";
import { boundedRunPrompt, runCreateBodyLimit } from "../runs/run-create-policy";
import { SpendAllowanceExceededError } from "../runs/spend";
import { SandboxMinutesExceededError } from "../runs/sandbox-minutes";
import { defaultModelForEngine } from "../runs/model-policy";
import {
  engineResolutionErrorBody,
  modelRefusalFor,
  modelProviderReadyForEngine,
  modelProviderReadinessErrorBody,
  resolveAcceptedEngine,
} from "../runs/engine-readiness";
import { pumpThread } from "../worker";
import { createRunResourceAuthorization } from "../resources/authorization";
import { resolveRunIntake, RunIntakeError } from "../resources/run-intake";
import {
  bumpSkillUsage,
  createSkillWithRevision,
  enabledSchedulesPinningSkill,
  getSkillForOrg,
  resolveSkillSelection,
  selectSkillList,
  updateSkillWithRevision,
  type SkillListRecord,
  type SkillRecord,
} from "./repo";

export const skillsRoutes = new Hono<AppEnv>();

skillsRoutes.use("*", orgScope);

function toSkillSummary(s: SkillListRecord) {
  return {
    id: s.id,
    org_id: s.orgId,
    name: s.name,
    // "skill" | "playbook" — same substrate, two product surfaces.
    kind: s.kind,
    description: s.description,
    tags: s.tags,
    // The skill's current immutable revision — the version a new run pins.
    current_version: s.currentVersion,
    // GitHub import provenance (null for hand-authored skills) — lets the UI
    // show where an imported skill came from and offer a per-skill resync.
    source_repo: s.sourceRepo,
    source_path: s.sourcePath,
    source_sha: s.sourceSha,
    usage_count: s.usageCount,
    last_run_at: s.lastRunAt ? s.lastRunAt.toISOString() : null,
    created_at: s.createdAt.toISOString(),
    updated_at: s.updatedAt.toISOString(),
  };
}

function toSkill(s: SkillRecord) {
  return { ...toSkillSummary(s), sections: s.sections };
}

function coerceStringArray(v: unknown): string[] {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : [];
}

function coerceSections(v: unknown): SkillSections {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  return {
    overview: coerceStringArray(o.overview),
    procedure: coerceStringArray(o.procedure),
    verify: coerceStringArray(o.verify),
  };
}

// List skills for the active org (newest first). An optional `?kind=` filter
// splits the shared substrate into its two product surfaces (Skills vs
// Playbooks pages); omitted → every kind. An unknown kind yields an empty list.
// `?view=library` does not read the instruction `sections`: an org with hundreds
// of imported skills carries megabytes of section content the library list never
// renders (the detail view fetches one skill by id instead).
skillsRoutes.get("/", async (c) => {
  const kindParam = c.req.query("kind");
  const kindFilter =
    kindParam && (SKILL_KINDS as readonly string[]).includes(kindParam)
      ? (kindParam as SkillKind)
      : null;
  const where = kindFilter
    ? and(eq(skills.orgId, c.get("orgId")), eq(skills.kind, kindFilter))
    : kindParam
      ? // an explicit but unrecognized kind matches nothing (fail closed)
        sql`false`
      : eq(skills.orgId, c.get("orgId"));
  if (c.req.query("view") === "picker") {
    const requestedLimit = Number.parseInt(c.req.query("limit") ?? "2000", 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(2000, Math.max(1, requestedLimit))
      : 2000;
    const rows = await db
      .select({
        id: skills.id,
        name: skills.name,
        kind: skills.kind,
        tags: skills.tags,
        currentVersion: skills.currentVersion,
      })
      .from(skills)
      .where(where)
      .orderBy(desc(skills.createdAt), desc(skills.id))
      .limit(limit);
    return c.json({
      skills: rows.map((row) => ({
        id: row.id,
        name: row.name,
        kind: row.kind,
        tags: row.tags,
        current_version: row.currentVersion,
      })),
    });
  }
  if (c.req.query("view") === "library") {
    const rows = await selectSkillList(where);
    return c.json({ skills: rows.map(toSkillSummary) });
  }
  const rows = await db
    .select()
    .from(skills)
    .where(where)
    .orderBy(desc(skills.createdAt), desc(skills.id));
  return c.json({ skills: rows.map(toSkill) });
});

// Fetch one skill (org-scoped) with its full instruction sections — the detail
// counterpart to the slim `view=library` list.
skillsRoutes.get("/:id", async (c) => {
  const row = await getSkillForOrg(c.get("orgId"), c.req.param("id"));
  if (!row) return c.json({ error: "skill not found" }, 404);
  return c.json(toSkill(row));
});

// Create a skill AND its version-1 revision (one transaction).
skillsRoutes.post("/", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return c.json({ error: "name is required" }, 400);

  // `kind` classifies the row as a plain skill (default) or a playbook. An
  // explicit unknown value is a client error, matching the engine check below.
  let kind: SkillKind = "skill";
  if (body.kind !== undefined) {
    if (
      typeof body.kind !== "string" ||
      !(SKILL_KINDS as readonly string[]).includes(body.kind)
    ) {
      return c.json({ error: `kind must be one of: ${SKILL_KINDS.join(", ")}` }, 400);
    }
    kind = body.kind as SkillKind;
  }

  const row = await createSkillWithRevision({
    orgId: c.get("orgId"),
    name,
    kind,
    description: typeof body.description === "string" ? body.description : "",
    tags: coerceStringArray(body.tags),
    sections: coerceSections(body.sections),
  });
  if (!row) return c.json({ error: "a skill with that name already exists" }, 409);
  return c.json(toSkill(row), 201);
});

// Update a skill (partial). A content change (name/description/sections) bumps
// current_version and appends a new immutable revision — old runs, pinned to
// their version, are never mutated. A tags-only edit doesn't mint a version.
skillsRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "skill not found" }, 404);
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  const patch: {
    name?: string;
    description?: string;
    tags?: string[];
    sections?: SkillSections;
  } = {};
  if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
  if (typeof body.description === "string") patch.description = body.description;
  if (body.tags !== undefined) patch.tags = coerceStringArray(body.tags);
  if (body.sections !== undefined) patch.sections = coerceSections(body.sections);

  let row: SkillRecord | null;
  try {
    row = await updateSkillWithRevision(c.get("orgId"), id, patch);
  } catch (error) {
    if (isUniqueViolationOf(error, "uq_skills_org_name")) {
      return c.json({ error: "a skill with that name already exists" }, 409);
    }
    throw error;
  }
  if (!row) return c.json({ error: "skill not found" }, 404);
  return c.json(toSkill(row));
});

// How many in-use names a refused delete lists; `total` counts them all, so the
// confirm strip can name a few and say how many more.
const IN_USE_NAMES_SHOWN = 5;

// Delete a skill (revisions cascade). A historical run keeps its own recorded
// skill_id/version/hash for provenance even after the skill is gone. Refused
// with 409 while an enabled automation or bot routine in this org pins it:
// every later firing would fail, so the member pauses or repoints those first.
skillsRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "skill not found" }, 404);
  const orgId = c.get("orgId");
  const holders = await enabledSchedulesPinningSkill(orgId, id);
  if (holders.length > 0) {
    return c.json(
      { error: "skill_in_use", used_by: holders.slice(0, IN_USE_NAMES_SHOWN), total: holders.length },
      409,
    );
  }
  const [row] = await db
    .delete(skills)
    .where(and(eq(skills.id, id), eq(skills.orgId, orgId)))
    .returning({ id: skills.id });
  if (!row) return c.json({ error: "skill not found" }, 404);
  return c.json({ deleted: true, id: row.id });
});

// Run a skill: create a REAL run through the durable command lane with the skill
// pinned to its current version (mem_op 0.1 — no more misleading metric-only
// "run"). Requires a `prompt` (the task the skill governs); bumps usage on accept.
skillsRoutes.post("/:id/run", runCreateBodyLimit, async (c) => {
  const id = c.req.param("id");
  if (!isUuid(id)) return c.json({ error: "skill not found" }, 404);
  const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || null;
  if (idempotencyKey && isReservedIdempotencyKey(idempotencyKey)) {
    return c.json(idempotencyKeyRefusal("reserved_idempotency_key", { optional: true }), 400);
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await c.req.text();
    if (text) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }

  if (!idempotencyKey) {
    try {
      await assertRunAdmissionOpen();
    } catch (error) {
      if (error instanceof RunAdmissionClosedError) {
        return c.json(error.body, 503);
      }
      throw error;
    }
  }

  // Preserve the established unkeyed API contract: a missing/cross-org skill
  // is a 404 before request validation. Keyed requests defer this lookup until
  // after the durable replay probe so deletion cannot break a lost-response
  // retry of a previously accepted run.
  let pinned = idempotencyKey
    ? null
    : await resolveSkillSelection(c.get("orgId"), { id });
  if (!idempotencyKey && !pinned) return c.json({ error: "skill not found" }, 404);

  const promptResult = boundedRunPrompt(body.prompt);
  if (!promptResult.ok) {
    return c.json(
      {
        error: promptResult.error === "prompt is required"
          ? "prompt is required to run a skill (a skill governs a task)"
          : promptResult.error,
      },
      promptResult.status,
    );
  }
  const prompt = promptResult.prompt;

  const resolvedEngine = resolveAcceptedEngine(body.engine);
  if (!resolvedEngine.ok) {
    return c.json(engineResolutionErrorBody(resolvedEngine), resolvedEngine.status);
  }
  const engine = resolvedEngine.engine;
  const model =
    typeof body.model === "string" && body.model.trim()
      ? body.model.trim()
      : defaultModelForEngine(engine);
  const refusal = await modelRefusalFor(engine, model, c.get("userId"));
  if (refusal) return c.json(refusal, 400);

  const intent: RunCommandIntent = {
    prompt,
    model,
    engine,
    parentRunId: null,
    requestedRepos: [],
    requestedResources: [],
    attachmentIds: [],
    memoryScope: "org",
    // The route means "run the current revision of this skill". Keep that raw
    // selection stable; the resolved immutable version belongs on the run.
    skillId: id,
    skillVersion: null,
    commandName: null,
    commandProvider: null,
    commandSessionId: null,
    commandCatalogRevision: null,
  };
  let replay;
  try {
    replay = await preflightRunCommandReplay({
      orgId: c.get("orgId"),
      idempotencyKey,
      intent,
    });
  } catch (error) {
    if (error instanceof RunPromptTooLargeError) {
      return c.json({ error: error.code }, 413);
    }
    if (error instanceof RunAdmissionClosedError) {
      return c.json(error.body, 503);
    }
    if (error instanceof SpendAllowanceExceededError) return c.json(error.body, 402);
    throw error;
  }
  if (replay?.status === "conflict") {
    return c.json({ error: "idempotency_key_reused", reason: replay.reason }, 409);
  }
  if (replay?.status === "replayed") {
    await bumpSkillUsage(c.get("orgId"), id);
    return c.json({ id: replay.runId }, 200);
  }

  if (!modelProviderReadyForEngine(engine, model)) {
    return c.json(modelProviderReadinessErrorBody(engine, model), 403);
  }

  // A first acceptance still resolves and pins the skill org-scoped before any
  // resource authorization or command persistence.
  pinned ??= await resolveSkillSelection(c.get("orgId"), { id });
  if (!pinned) return c.json({ error: "skill not found" }, 404);

  let intake;
  try {
    intake = await resolveRunIntake(
      { source: "api", text: prompt },
      { authorize: createRunResourceAuthorization(c.get("orgId")) },
    );
  } catch (error) {
    if (error instanceof RunIntakeError) {
      return c.json(
        { error: error.code, ...error.diagnostic },
        error.code === "resource_unauthorized" ? 403 : 400,
      );
    }
    throw error;
  }

  const runId = crypto.randomUUID();
  let accepted;
  try {
    accepted = await acceptRunCommand({
      idempotencyKey,
      orgId: c.get("orgId"),
      actorId: c.get("userId"),
      intent,
      run: {
        id: runId,
        prompt,
        model,
        engine,
        parentRunId: null,
        threadId: runId,
        // Skill runs are bare-workdir, organization-scoped fresh roots (like a
        // scheduled firing) — the branch's multi-repo + memory-scope command shape.
        repos: [...intake.repos],
        resolvedResources: intake.resources,
        memoryScope: "org",
        skillId: pinned.skillId,
        skillVersion: pinned.version,
        skillContentHash: pinned.contentHash,
        // A skill "Run" applies a versioned product skill; it is never a native provider command.
        commandName: null,
        commandProvider: null,
        commandSessionId: null,
        commandCatalogRevision: null,
      },
    });
  } catch (error) {
    if (error instanceof RunPromptTooLargeError) {
      return c.json({ error: error.code }, 413);
    }
    if (error instanceof RunAdmissionClosedError) {
      return c.json(error.body, 503);
    }
    if (error instanceof SpendAllowanceExceededError) return c.json(error.body, 402);
    if (error instanceof SandboxMinutesExceededError) return c.json(error.body, 402);
    throw error;
  }
  if (accepted.status === "conflict") {
    return c.json({ error: "idempotency_key_reused", reason: accepted.reason }, 409);
  }
  if (accepted.status === "created") await pumpThread(accepted.runId);
  await bumpSkillUsage(c.get("orgId"), id);
  return c.json({ id: accepted.runId }, accepted.status === "created" ? 201 : 200);
});
