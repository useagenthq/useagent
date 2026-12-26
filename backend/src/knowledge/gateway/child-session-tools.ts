import type { ToolCallResult } from "./tools";
import { errorResult, textResult } from "./tool-results";
import { mintToolToken, type ToolTokenClaims } from "./token";
import { getRunForOrg } from "../../runs/repo";
import { persistedEngineModelReadyForDispatch } from "../../runs/engine-readiness";
import { sessionCapabilities } from "../../engines/capabilities";
import {
  childSessionEventLimit,
  childSessionLimit,
  createChildSession,
  gatherChildSessions,
  listChildSessionEvents,
  listChildSessions,
} from "../../runs/child-sessions";
import { acceptProductChildBatch } from "../../runs/child-thread-batch-service";
import { CHILD_BATCH_LIMIT, CHILD_PROMPT_MAX_CHARS, CHILD_TITLE_MAX_CHARS } from "../../runs/child-session-policy";
import { productChildThreadsEnabled } from "../../runs/thread-relationship-switch";
import { MENTIONS_MAX, distinctBotsHandedOffByRun, handoffToBot, handoffsAvailable, resolveBotMention } from "../../bots/handoffs";
import type { GatewayToolListOptions } from "./operation-registry";
import { botsEnabled } from "../../bots/rollout";
import { memoryConfig } from "../../env";
import { listSecretMeta } from "../../secrets/store";
import { gatewayUnavailableToolFilteringEnabled } from "./gateway-meta-tools";
import { productFlagsForToolList } from "./product-flags";
import { repositoriesForRun } from "./repository-tools";
import { ENGINE_IDS, type EngineId } from "../../db/schema";

const GCP_CREDENTIAL_SECRET_NAMES = new Set([
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCP_SERVICE_ACCOUNT_KEY",
]);

const MAX_TEXT_EVENT_LINES = 20;
const MAX_TEXT_PAYLOAD_CHARS = 320;

export const CHILD_SESSION_TOOLS = [
  {
    name: "child_session_create",
    description:
      "Create one durable, messageable child thread inheriting this run's authority and scope. Idempotent by idempotencyKey.",
    inputSchema: {
      type: "object",
      properties: {
        idempotencyKey: { type: "string", description: "Stable caller key within this run." },
        prompt: { type: "string", description: `Child task prompt (max ${CHILD_PROMPT_MAX_CHARS} chars).` },
        title: { type: "string", description: `Child title (max ${CHILD_TITLE_MAX_CHARS} chars).` },
      },
      required: ["idempotencyKey", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "child_session_create_many",
    description:
      "Atomically create 1-20 durable child threads for fan-out inheriting this run's authority. Accepted or rejected together.",
    inputSchema: {
      type: "object",
      properties: {
        idempotencyKey: { type: "string", description: "Stable key for this fan-out batch." },
        children: {
          type: "array",
          minItems: 1,
          maxItems: CHILD_BATCH_LIMIT,
          items: {
            type: "object",
            properties: {
              title: { type: "string", maxLength: CHILD_TITLE_MAX_CHARS },
              prompt: { type: "string", maxLength: CHILD_PROMPT_MAX_CHARS },
              engine: { type: "string" },
              model: { type: "string" },
            },
            required: ["title", "prompt"],
            additionalProperties: false,
          },
        },
      },
      required: ["idempotencyKey", "children"],
      additionalProperties: false,
    },
  },
  {
    name: "child_session_list",
    description:
      "List durable child sessions for this thread with bounded event references.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max sessions." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "child_session_events",
    description:
      "Read a bounded page of durable native events for one child session.",
    inputSchema: {
      type: "object",
      properties: {
        childRunId: { type: "string", description: "Child run id from child_session_create/list." },
        cursor: { type: "integer", description: "Last seen seq (-1 or omit for first page)." },
        cursorRunId: { type: "string", description: "cursorRunId from previous page when continuing across turns." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max events." },
      },
      required: ["childRunId"],
      additionalProperties: false,
    },
  },
  {
    name: "child_session_gather",
    description:
      "Gather bounded status summaries (event counts and refs) for child sessions in this thread.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max sessions." },
      },
      additionalProperties: false,
    },
  },
] as const;

/** Agent-side @mention: hand part of the work to a named bot on that bot's own preset. */
export const BOT_HANDOFF_TOOL = {
  name: "bot_handoff",
  description:
    "Delegate a task to another bot by name or id in a durable child thread using that bot's engine, model, and rules. Idempotent by idempotencyKey; read results with child_session_gather.",
  inputSchema: {
    type: "object",
    properties: {
      idempotencyKey: { type: "string", description: "Stable key for retry safety." },
      bot: { type: "string", description: "Bot name (case-insensitive) or id." },
      prompt: { type: "string", description: `Task prompt (max ${CHILD_PROMPT_MAX_CHARS} chars).` },
      title: { type: "string", description: `Short title (max ${CHILD_TITLE_MAX_CHARS} chars).` },
    },
    required: ["idempotencyKey", "bot", "prompt"],
  },
} as const;

export const CHILD_SESSION_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...CHILD_SESSION_TOOLS.map((tool) => tool.name), BOT_HANDOFF_TOOL.name],
);

/** The one place the tool-list options are derived from a caller's claims (registry and MCP both use it).
 *  The product families follow the primary's answer in gateway mode (see product-flags). */
export async function gatewayToolListOptionsFor(
  claims: ToolTokenClaims,
  slack = false,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<GatewayToolListOptions> {
  const filterUnavailable = gatewayUnavailableToolFilteringEnabled(env);
  const [run, flags] = await Promise.all([
    getRunForOrg(claims.orgId, claims.runId),
    productFlagsForToolList(claims.orgId),
  ]);
  const childSessions = childSessionToolsEnabledForRun(run);
  const base: GatewayToolListOptions = {
    childSessions,
    orgId: claims.orgId,
    slack,
    productChildThreads: flags.childThreads,
    bots: flags.bots,
  };
  if (!filterUnavailable || !run) return base;
  const gcsSecrets = await listSecretMeta(claims.orgId).catch(() => null);
  const hasGcsCredential = gcsSecrets === null
    ? true
    : gcsSecrets.some((secret) => GCP_CREDENTIAL_SECRET_NAMES.has(secret.name));
  return {
    ...base,
    memory: memoryConfig() !== null,
    gcs: hasGcsCredential,
    github: repositoriesForRun(run.repos ?? [], run.resolvedResources ?? []).length > 0,
    desktop: Boolean(run.sandboxId),
  };
}

export function advertisedChildSessionTools(
  productChildren = productChildThreadsEnabled(),
  orgId: string | null = null,
  bots = botsEnabled(orgId),
): readonly ((typeof CHILD_SESSION_TOOLS)[number] | typeof BOT_HANDOFF_TOOL)[] {
  // The bots surface is org-flagged: the handoff tool is advertised exactly when
  // the turn prompt tells this org's agents about bots.
  if (productChildren) return bots ? [...CHILD_SESSION_TOOLS, BOT_HANDOFF_TOOL] : CHILD_SESSION_TOOLS;
  return CHILD_SESSION_TOOLS
    .filter((tool) => tool.name !== "child_session_create_many")
    .map((tool) => tool.name === "child_session_create"
      ? {
          ...tool,
          description: "Create one durable legacy deferred child turn in the current thread. It starts after the current turn settles and is not an independently messageable product thread.",
        }
      : tool) as readonly (typeof CHILD_SESSION_TOOLS)[number][];
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseChildBatchChildren(values: unknown[], parentEngine: EngineId): {
  children: Array<{
    title: string;
    prompt: string;
    engine: EngineId | null;
    model: string | null;
  }>;
} | { error: string } {
  const children = [];
  for (const [index, value] of values.entries()) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { error: `children[${index}] must be an object with title and prompt.` };
    }
    const child = value as Record<string, unknown>;
    if (child.title !== undefined && child.title !== null && typeof child.title !== "string") {
      return { error: `children[${index}].title must be a string.` };
    }
    const title = cleanString(child.title);
    if (!title) return { error: `children[${index}].title is required.` };
    if (title.length > CHILD_TITLE_MAX_CHARS) {
      return { error: `children[${index}].title is longer than ${CHILD_TITLE_MAX_CHARS} characters.` };
    }
    if (child.prompt !== undefined && child.prompt !== null && typeof child.prompt !== "string") {
      return { error: `children[${index}].prompt must be a string.` };
    }
    const prompt = cleanString(child.prompt);
    if (!prompt) return { error: `children[${index}].prompt is required.` };
    const engine = cleanString(child.engine);
    if (engine && !(ENGINE_IDS as readonly string[]).includes(engine)) {
      return { error: `children[${index}].engine must be one of: ${ENGINE_IDS.join(", ")}.` };
    }
    const model = cleanString(child.model);
    if (prompt.length > CHILD_PROMPT_MAX_CHARS) {
      return { error: `children[${index}].prompt is longer than ${CHILD_PROMPT_MAX_CHARS} characters.` };
    }
    if (engine && engine !== parentEngine && !model) {
      return { error: `children[${index}].model is required when engine differs from this run's engine (${parentEngine}).` };
    }
    children.push({
      title,
      prompt,
      engine: (engine as EngineId) || null,
      model: model || null,
    });
  }
  return { children };
}

function stableJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, stableJsonValue(entry)]),
    );
  }
  return value;
}

function payloadPreview(payload: unknown): {
  readonly text: string;
  readonly truncated: boolean;
} {
  const serialized = JSON.stringify(stableJsonValue(payload)) ?? "null";
  if (serialized.length <= MAX_TEXT_PAYLOAD_CHARS) {
    return { text: serialized, truncated: false };
  }
  let low = 0;
  let high = serialized.length;
  let text = JSON.stringify({ preview: "", truncated: true });
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = JSON.stringify({
      preview: serialized.slice(0, middle),
      truncated: true,
    });
    if (candidate.length <= MAX_TEXT_PAYLOAD_CHARS) {
      text = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return {
    text,
    truncated: true,
  };
}

function childSessionToolsEnabledForRun(
  run: Awaited<ReturnType<typeof getRunForOrg>>,
): boolean {
  if (!run || run.status !== "running" || run.expectedSandbox) return false;
  // Gateway child sessions are engine-independent product commands. The rollout
  // decides whether creation uses legacy deferred turns or independently
  // dispatchable child threads; neither requires a provider-native session id.
  const capabilities = sessionCapabilities(run.engine, {
    desktop: Boolean(run.sandboxId),
    knowledgeTools: true,
  });
  return (
    capabilities.gatewayChildSessions &&
    (primaryApiOrigin() !== null || persistedEngineModelReadyForDispatch(run.engine, run.model))
  );
}

export async function childSessionToolsEnabled(
  claims: ToolTokenClaims,
): Promise<boolean> {
  return childSessionToolsEnabledForRun(await getRunForOrg(claims.orgId, claims.runId));
}

async function currentRun(claims: ToolTokenClaims) {
  const run = await getRunForOrg(claims.orgId, claims.runId);
  return run?.status === "running" ? run : null;
}

async function create(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const run = await currentRun(claims);
  if (!run || !(await childSessionToolsEnabled(claims))) {
    return errorResult(
      "Child sessions are not enabled for the current live run; they work on every engine but require an active live turn with a dispatch-ready engine and model.",
    );
  }
  const idempotencyKey = cleanString(args.idempotencyKey);
  const prompt = cleanString(args.prompt);
  const title = cleanString(args.title);
  if (!idempotencyKey)
    return errorResult("child_session_create requires idempotencyKey.");
  if (!prompt) return errorResult("child_session_create requires prompt.");
  if (prompt.length > CHILD_PROMPT_MAX_CHARS) {
    return errorResult(
      `child_session_create prompt exceeds ${CHILD_PROMPT_MAX_CHARS} characters.`,
    );
  }

  const outcome = await createChildSession({
    orgId: claims.orgId,
    actorId: claims.userId || null,
    parentRunId: run.id,
    threadId: run.threadId,
    prompt,
    title: title || undefined,
    engine: run.engine,
    model: run.model,
    repos: run.repos,
    memoryScope: run.memoryScope,
    idempotencyKey,
  });
  if (outcome.status === "conflict") {
    return errorResult(
      "idempotencyKey was already used for different child session input.",
    );
  }
  return textResult(
    `${outcome.status === "created" ? "Created" : "Replayed"} child session ${outcome.child.id} (${outcome.child.status}).`,
    { status: outcome.status, child: outcome.child },
  );
}

async function createMany(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const run = await currentRun(claims);
  if (!run || !(await childSessionToolsEnabled(claims)) || !productChildThreadsEnabled()) {
    return errorResult("Product child fan-out is not enabled for the current live run.");
  }
  const idempotencyKey = cleanString(args.idempotencyKey);
  if (!idempotencyKey) return errorResult("child_session_create_many requires idempotencyKey.");
  if (!Array.isArray(args.children) || args.children.length < 1 || args.children.length > CHILD_BATCH_LIMIT) {
    return errorResult(`child_session_create_many requires 1 to ${CHILD_BATCH_LIMIT} children.`);
  }
  const result = parseChildBatchChildren(args.children, run.engine);
  if ("error" in result) return errorResult(result.error);
  const { children } = result;
  try {
    const outcome = await acceptProductChildBatch({
      orgId: claims.orgId,
      actorId: claims.userId || null,
      parentRunId: run.id,
      parentThreadId: run.threadId,
      idempotencyKey,
      children: children as Parameters<typeof acceptProductChildBatch>[0]["children"],
    });
    if (outcome.status === "conflict") return errorResult("idempotencyKey was already used for different fan-out input.");
    return textResult(
      `${outcome.status === "created" ? "Created" : "Replayed"} ${outcome.children.length} child threads.`,
      outcome,
    );
  } catch (error) {
    return errorResult(error instanceof Error ? error.message : "child fan-out failed");
  }
}

async function list(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (!(await childSessionToolsEnabled(claims))) {
    return errorResult(
      "Child sessions are not enabled for the current live run; they work on every engine but require an active live turn with a dispatch-ready engine and model.",
    );
  }
  const children = await listChildSessions({
    orgId: claims.orgId,
    threadId: claims.threadId,
    limit: args.limit,
  });
  return textResult(
    children.length === 0
      ? "No child sessions exist for this thread."
      : children
          .map(
            (child) =>
              `${child.id} ${child.status} ${child.eventRef} ${child.promptPreview}`,
          )
          .join("\n"),
    { children, limit: childSessionLimit(args.limit) },
  );
}

async function events(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (!(await childSessionToolsEnabled(claims))) {
    return errorResult(
      "Child sessions are not enabled for the current live run.",
    );
  }
  const childRunId = cleanString(args.childRunId);
  if (!childRunId)
    return errorResult("child_session_events requires childRunId.");
  const page = await listChildSessionEvents({
    orgId: claims.orgId,
    threadId: claims.threadId,
    childRunId,
    cursor: args.cursor,
    cursorRunId: args.cursorRunId,
    limit: args.limit,
  });
  if (!page) return errorResult("child session not found", { status: 404 });
  const shownEvents = page.events.slice(0, MAX_TEXT_EVENT_LINES);
  const hasHiddenReturnedEvents = page.events.length > shownEvents.length;
  const more = hasHiddenReturnedEvents || page.hasMore;
  const textCursor = hasHiddenReturnedEvents
    ? shownEvents.at(-1)?.seq ?? null
    : page.nextCursor;
  const lines = shownEvents.map((event) => {
    const payload = payloadPreview(event.payload);
    return `seq=${event.seq} provider=${event.provider} event_type=${event.eventType} payload=${payload.text} payload_truncated=${payload.truncated}`;
  });
  return textResult(
    [
      `Child run: ${page.childRunId}`,
      `Returned: ${page.events.length}; shown: ${shownEvents.length}; more: ${more}; cursor: ${textCursor ?? "end"}; ref: ${page.eventRef}`,
      ...lines,
    ].join("\n"),
    { ...page, limit: childSessionEventLimit(args.limit) },
  );
}

async function gather(
  claims: ToolTokenClaims,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (!(await childSessionToolsEnabled(claims))) {
    return errorResult(
      "Child sessions are not enabled for the current live run.",
    );
  }
  const children = await gatherChildSessions({
    orgId: claims.orgId,
    threadId: claims.threadId,
    limit: args.limit,
  });
  return textResult(
    children.length === 0
      ? "No child sessions exist for this thread."
      : children
          .map(
            (child) =>
              `${child.id} ${child.status} events=${child.eventCount} ref=${child.eventRef}`,
          )
          .join("\n"),
    { children, limit: childSessionLimit(args.limit) },
  );
}

async function handoff(claims: ToolTokenClaims, args: Record<string, unknown>): Promise<ToolCallResult> {
  const run = await currentRun(claims);
  if (!run || !(await childSessionToolsEnabled(claims))) {
    return errorResult("Handoffs require an active live turn with a dispatch-ready engine and model.");
  }
  if (!handoffsAvailable(claims.orgId)) {
    return errorResult("Bot handoffs need the bots surface and product child threads enabled for this organization.");
  }
  const idempotencyKey = cleanString(args.idempotencyKey);
  const mention = cleanString(args.bot);
  const prompt = cleanString(args.prompt);
  const title = cleanString(args.title);
  if (!idempotencyKey) return errorResult("bot_handoff requires idempotencyKey.");
  if (!mention) return errorResult("bot_handoff requires bot (name or id).");
  if (!prompt) return errorResult("bot_handoff requires prompt.");
  if (prompt.length > CHILD_PROMPT_MAX_CHARS) return errorResult(`bot_handoff prompt exceeds ${CHILD_PROMPT_MAX_CHARS} characters.`);
  const bot = await resolveBotMention(claims.orgId, mention);
  if (!bot) return errorResult(`No bot named ${mention}. Bots are listed in the workspace's Bots page.`);
  const handedThisTurn = await distinctBotsHandedOffByRun(claims.orgId, run.id);
  if (!handedThisTurn.has(bot.id) && handedThisTurn.size >= MENTIONS_MAX) {
    return errorResult(`This turn already handed work to ${MENTIONS_MAX} bots; finish with those before involving more.`);
  }
  const outcome = await handoffToBot({
    orgId: claims.orgId,
    actorId: claims.userId || null,
    parentRunId: run.id,
    threadId: run.threadId,
    bot,
    text: prompt,
    title: title || undefined,
    idempotencyKey: `${idempotencyKey}:${bot.id}`,
  });
  switch (outcome.status) {
    case "conflict":
      return errorResult("idempotencyKey was already used for a different handoff.");
    case "refused":
      return errorResult(
        outcome.reason === "self"
          ? `Handoff refused: this thread already belongs to ${bot.name}. Do this part yourself here.`
          : outcome.reason === "cycle"
            ? `Handoff refused: ${bot.name} already sits above this thread in the delegation chain. Do this part yourself here.`
            : outcome.reason === "depth"
              ? "Handoff refused: this thread is as deep as delegation goes. Do this part yourself here."
              : `Handoff refused: this thread or ${bot.name} has reached its handoff cap${outcome.retryAfterMs ? ` (retry in about ${Math.max(1, Math.ceil(outcome.retryAfterMs / 60_000))} min)` : ""}. Do this part yourself here.`,
      );
    case "busy":
      return errorResult(`${bot.name}'s delegated thread is busy and your ask was not queued. Say so in your reply; do not retry this turn.`);
    case "not_found":
    case "unavailable":
    case "failed":
      return errorResult(`Handoff to ${bot.name} failed (${outcome.error ?? outcome.status}). Do this part yourself here.`);
    case "created":
    case "followed_up":
    case "replayed": {
      // The only successes, listed by name: a new status can never read as one by default.
      const verb = outcome.status === "created" ? "Handed off to" : outcome.status === "followed_up" ? "Continued the existing handoff to" : "Replayed handoff to";
      return textResult(
        `${verb} ${bot.name} in child session ${outcome.threadId}. Do not do the bot's part or write as the bot; read its result with child_session_gather when it settles.`,
        { status: outcome.status, bot: { id: bot.id, name: bot.name, engine: bot.engine }, child: { id: outcome.threadId } },
      );
    }
    default: {
      const unhandled: never = outcome.status;
      return errorResult(`Handoff to ${bot.name} ended in an unexpected state (${String(unhandled)}). Do this part yourself here.`);
    }
  }
}

export async function executeChildSessionToolLocal(
  claims: ToolTokenClaims,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (name === "child_session_create") return create(claims, args);
  if (name === "child_session_create_many") return createMany(claims, args);
  if (name === "child_session_list") return list(claims, args);
  if (name === "child_session_events") return events(claims, args);
  if (name === "child_session_gather") return gather(claims, args);
  if (name === BOT_HANDOFF_TOOL.name) return handoff(claims, args);
  return errorResult(`Unknown tool: ${name}`);
}

function primaryApiOrigin(): string | null {
  if (!process.env.GATEWAY_DATABASE_URL) return null;
  const raw = process.env.USEAGENT_API_ORIGIN?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

async function executeThroughPrimaryApi(
  origin: string,
  claims: ToolTokenClaims,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const remainingTtlMs = Math.max(1, Math.min(30_000, claims.exp - Date.now()));
  const token = mintToolToken(
    {
      orgId: claims.orgId,
      userId: claims.userId,
      threadId: claims.threadId,
      runId: claims.runId,
      scope: claims.scope,
    },
    remainingTtlMs,
  );
  const response = await fetch(`${origin}/api/internal/child-sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name, arguments: args }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => null)) as
    | { result?: ToolCallResult; error?: string }
    | null;
  if (!response.ok || !body?.result) {
    return errorResult(
      body?.error ?? `child-session control plane returned HTTP ${response.status}`,
      { status: response.status },
    );
  }
  return body.result;
}

/**
 * The standalone gateway runs with a restricted database role that can read
 * runs but never INSERT runs/run_commands/run_admissions - exactly what
 * creating a child session does. Mirror the automation/approval seam: in
 * gateway mode every child-session operation is delegated to the loopback
 * primary API under a freshly minted, short-lived copy of the current live
 * capability; the primary re-verifies liveness and tenant identity before
 * executing. In-backend (non-gateway) mode keeps the direct path.
 */
export async function executeChildSessionTool(
  claims: ToolTokenClaims,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const origin = primaryApiOrigin();
  if (process.env.GATEWAY_DATABASE_URL && !origin) {
    return errorResult(
      "child-session control plane is not configured; ask the workspace operator to set USEAGENT_API_ORIGIN for the gateway, then retry",
    );
  }
  return origin
    ? executeThroughPrimaryApi(origin, claims, name, args)
    : executeChildSessionToolLocal(claims, name, args);
}
