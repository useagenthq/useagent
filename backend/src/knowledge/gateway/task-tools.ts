import { TASK_STATUSES, type TaskStatus } from "../../db/schema";
import { getRunForOrg } from "../../runs/repo";
import {
  createTask,
  getTaskForOrg,
  listTasksForOrg,
  updateTask,
  type TaskRecord,
} from "../../tasks/repo";
import { isPgInteger } from "../../util/pg-integer";
import type { ToolTokenClaims } from "./token";
import type { ToolCallResult } from "./tools";

const TASK_NOT_FOUND = "That task is not available to this organization.";

// ---------------------------------------------------------------------------
// Durable task gateway (Tier-2). An agent mid-run creates and updates ORG-SCOPED
// tasks that OUTLIVE the session - the durability win over an in-sandbox / MCP
// task server whose state dies with the process. Identity, org, and the default
// project are derived SERVER-side from the run-scoped token (never a tool
// argument): a tampered token fails closed upstream, and every read/write is
// pinned to the token's org. `project` defaults to the run's primary repo.
// ---------------------------------------------------------------------------

export const TASK_TOOLS = [
  {
    name: "task_create",
    description:
      "Create a durable org task that outlives this session. Project defaults to this run's primary repo.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Task title." },
        body: { type: "string", description: "Optional notes." },
        status: {
          type: "string",
          enum: [...TASK_STATUSES],
          description: "Initial column (default 'todo').",
        },
        priority: {
          type: "integer",
          minimum: -2147483648,
          maximum: 2147483647,
          description: "Priority (higher = more urgent).",
        },
        project: {
          type: "string",
          description: "Project key ('owner/name' or label; default run's repo).",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "task_list",
    description:
      "List durable org tasks. Defaults to this run's project; pass project='' for unfiled or all_projects=true for all.",
    inputSchema: {
      type: "object",
      properties: {
        all_projects: { type: "boolean", description: "List across all projects." },
        project: { type: "string", description: "Project key (default run's repo)." },
        status: { type: "string", enum: [...TASK_STATUSES], description: "Optional status filter." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max tasks (default 50)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "task_update",
    description: "Update a durable org task by id (status, title, body, or priority).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id from task_list." },
        status: { type: "string", enum: [...TASK_STATUSES], description: "New status." },
        title: { type: "string", description: "New title." },
        body: { type: "string", description: "New notes." },
        priority: {
          type: "integer",
          minimum: -2147483648,
          maximum: 2147483647,
          description: "New priority.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
] as const;

export const TASK_TOOL_NAMES: ReadonlySet<string> = new Set(TASK_TOOLS.map((tool) => tool.name));

function error(text: string): ToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

function summarizeTask(t: TaskRecord): Record<string, unknown> {
  return {
    id: t.id,
    projectId: t.projectId,
    project: t.projectKey,
    title: t.title,
    body: t.body,
    status: t.status,
    priority: t.priority,
  };
}

/** The run's primary repository ("owner/name"), or null - the default project a
 *  mid-run task is filed under when the agent passes no explicit `project`. */
async function runPrimaryProject(
  claims: ToolTokenClaims,
): Promise<{ id: string | null; key: string | null }> {
  const run = await getRunForOrg(claims.orgId, claims.runId);
  return { id: run?.projectId ?? null, key: run?.repo ?? null };
}

/** Resolve the effective project: an explicit non-empty arg wins; an explicit
 *  empty string means "unfiled"; an absent arg falls back to the run's repo. */
function resolveProject(
  arg: unknown,
  fallback: string | null,
): { value: string | null; explicit: boolean } {
  if (typeof arg === "string") {
    const trimmed = arg.trim();
    return { value: trimmed ? trimmed : null, explicit: true };
  }
  return { value: fallback, explicit: false };
}

function coerceStatus(arg: unknown): TaskStatus | null | undefined {
  if (arg === undefined) return undefined;
  return typeof arg === "string" && (TASK_STATUSES as readonly string[]).includes(arg)
    ? (arg as TaskStatus)
    : null;
}

async function createTaskTool(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const title = typeof args.title === "string" ? args.title.trim() : "";
  if (!title) return error("task_create requires a non-empty `title`.");

  const status = coerceStatus(args.status);
  if (status === null) {
    return error(`task_create: status must be one of: ${TASK_STATUSES.join(", ")}.`);
  }
  if (args.priority !== undefined && args.priority !== null && !isPgInteger(args.priority)) {
    return error(
      "task_create: priority must be a whole number from -2147483648 to 2147483647.",
    );
  }

  const runProject = await runPrimaryProject(claims);
  const { value: project, explicit } = resolveProject(args.project, runProject.key);
  const created = await createTask({
    orgId: claims.orgId,
    projectId: explicit ? null : runProject.id,
    projectKey: project,
    title,
    body: typeof args.body === "string" ? args.body : null,
    status: status ?? undefined,
    priority: isPgInteger(args.priority) ? args.priority : undefined,
    createdByUserId: claims.userId || null,
    // Provenance: the run that created this durable task.
    sourceRunId: claims.runId,
  });

  return {
    content: [
      {
        type: "text",
        text: `Created durable task "${created.title}" (${created.status}) in project ${created.projectKey ?? "(none)"}. Task id: ${created.id}.`,
      },
    ],
    structuredContent: { task: summarizeTask(created) },
  };
}

async function listTasksTool(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const statusFilter = coerceStatus(args.status);
  if (statusFilter === null) {
    return error(`task_list: status must be one of: ${TASK_STATUSES.join(", ")}.`);
  }
  if (args.all_projects !== undefined && typeof args.all_projects !== "boolean") {
    return error("task_list: `all_projects` must be a boolean.");
  }
  const rawLimit = typeof args.limit === "number" ? Math.trunc(args.limit) : 50;
  if (rawLimit < 1 || rawLimit > 100) {
    return error("task_list: `limit` must be between 1 and 100.");
  }
  const runProject = await runPrimaryProject(claims);
  const { value: project, explicit } = resolveProject(args.project, runProject.key);
  const selection =
    args.all_projects === true
      ? ({ scope: "all" } as const)
      : explicit
        ? ({ projectKey: project } as const)
        : runProject.id
          ? ({ projectId: runProject.id } as const)
          : ({ projectKey: null } as const);
  const rows = await listTasksForOrg(claims.orgId, selection, rawLimit);
  const filtered = statusFilter ? rows.filter((t) => t.status === statusFilter) : rows;

  const tasks = filtered.map(summarizeTask);
  let header = "Unfiled tasks";
  if (args.all_projects === true) header = "Tasks (all projects)";
  else if (project) header = `Tasks for project ${project}`;
  const lines = filtered.length
    ? filtered.map((t) => `- [${t.status}] ${t.title} (id ${t.id})`).join("\n")
    : "(no tasks)";

  return {
    content: [{ type: "text", text: `${header}:\n${lines}` }],
    structuredContent: { tasks },
  };
}

async function updateTaskTool(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
  if (!taskId) return error("task_update requires an exact `taskId` from task_list.");
  if (typeof args.title === "string" && !args.title.trim()) {
    return error("task_update: title cannot be empty.");
  }

  const status = coerceStatus(args.status);
  if (status === null) {
    return error(`task_update: status must be one of: ${TASK_STATUSES.join(", ")}.`);
  }
  if (args.priority !== undefined && args.priority !== null && !isPgInteger(args.priority)) {
    return error(
      "task_update: priority must be a whole number from -2147483648 to 2147483647.",
    );
  }

  const patch: {
    title?: string;
    body?: string | null;
    status?: TaskStatus;
    priority?: number;
  } = {};
  if (typeof args.title === "string" && args.title.trim()) patch.title = args.title.trim();
  if (typeof args.body === "string") patch.body = args.body;
  if (status !== undefined) patch.status = status;
  if (isPgInteger(args.priority)) patch.priority = args.priority;

  if (Object.keys(patch).length === 0) {
    // Nothing to change: confirm the task exists (org-scoped) so the agent gets
    // a not-found signal rather than a silent no-op on a stale id.
    const current = await getTaskForOrg(claims.orgId, taskId);
    if (!current) return error(TASK_NOT_FOUND);
    return {
      content: [{ type: "text", text: `No changes provided for task ${taskId}.` }],
      structuredContent: { task: summarizeTask(current) },
    };
  }

  const updated = await updateTask(claims.orgId, taskId, patch);
  if (!updated) return error(TASK_NOT_FOUND);
  return {
    content: [
      { type: "text", text: `Updated task "${updated.title}" - now ${updated.status}.` },
    ],
    structuredContent: { task: summarizeTask(updated) },
  };
}

export async function executeTaskTool(
  claims: ToolTokenClaims,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (name === "task_create") return createTaskTool(claims, args);
  if (name === "task_list") return listTasksTool(claims, args);
  if (name === "task_update") return updateTaskTool(claims, args);
  return error(`Unknown tool: ${name}`);
}
