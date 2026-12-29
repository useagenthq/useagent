import { productChildThreadsEnabled } from "../runs/thread-relationship-switch";
import { MEMORY_TURN_GUIDANCE, MEMORY_TURN_GUIDANCE_NO_TOOLS } from "../memory/memory-skill-text";
import { renderNovelMemoryContext, type RecalledMemoryContext } from "../memory/memory-block";

export const MAX_PREAMBLE_MEMORY_KEYS = 64;

/** The provider-neutral context needed to compose one agent turn. */
export interface TurnPromptContext {
  readonly prompt: string;
  readonly bootstrapContext: string;
  /** Prior thread turns a RESUMED session never saw (they failed before any engine
   *  ran). A fresh session gets them through bootstrapContext instead. */
  readonly unseenTurnsContext?: string;
  readonly turnContext: string;
  /** Structured recalled memory for session-level deduplication on resumed turns. */
  readonly recalledMemory?: RecalledMemoryContext | null;
  readonly memoryEnabled?: boolean;
  readonly resourceContext?: string;
  readonly skillContext?: string;
  readonly skillCatalogContext?: string;
  /** Controller-only bot roster and delegation policy; absent on bot-owned/chat turns. */
  readonly botContext?: string;
  /** Owning bot assignment (<bot_assignment>) for bot-owned threads; deduplicated on resumed turns. */
  readonly botIdentity?: string;
  readonly inputContext?: string;
  readonly commandName?: string | null;
  readonly orgId?: string | null;
  readonly origin?: string | null;
  /** The conversation the run belongs to; names the port bridge the user opens. */
  readonly threadId?: string;
  /** Says a fresh sandbox replaced the thread's earlier one; follows turnContext. */
  readonly workspaceNotice?: string;
  /** What a resumed session already holds; absent or null sends every block. */
  readonly priorPreamble?: PreambleHashes | null;
  /** The run's engine, for a rule that is true of one engine only. */
  readonly engine?: EngineId;
}

const CORE_OPERATING_RULES =
  "If a required tool, API, credential, or file is unavailable or repeatedly returns " +
  "auth/permission errors (401/403), not-found, or empty results, do NOT sleep-and-retry " +
  "it in a loop. Treat that dependency as unavailable: skip the sub-step it blocks, do " +
  "everything else the task allows, and finish. A partial result that explicitly names " +
  "what was skipped and why is far better than hanging until a timeout. Never block a " +
  "whole task on one missing dependency.";

const BROWSER_OPERATING_RULES =
  "When browser tools are available, reuse the existing visible tab and prefer bounded " +
  "DOM/locator actions. On complex dynamic pages, never request an unbounded full " +
  "accessibility snapshot: limit it by target or depth. If structural inspection times " +
  "out once, switch to a viewport screenshot plus coordinate tools instead of repeating " +
  "the same snapshot. Do not close the browser unless the user asks you to. Inspection " +
  "screenshots stay internal; publish an artifact only when the user requests a " +
  "screenshot file or durable proof.";

/**
 * Global agent operating rules, injected once per fresh native session. A
 * resumed session already holds them in its native history, just like the
 * reconstructed bootstrap context.
 */
export const AGENT_OPERATING_RULES =
  `<operating_rules>\n${CORE_OPERATING_RULES} ${BROWSER_OPERATING_RULES}\n</operating_rules>\n\n`;

/** Capability-gated operating rules: omits browser/screenshot guidance when
 * neither desktop nor browser control is available in this session. */
export function operatingRulesPrompt(executionCapabilities: ExecutionCapabilitySnapshot): string {
  const { desktop, browser } = executionCapabilities.facilities;
  if (desktop.availability === "unsupported" && browser.availability === "unsupported") {
    return `<operating_rules>\n${CORE_OPERATING_RULES}\n</operating_rules>\n\n`;
  }
  return AGENT_OPERATING_RULES;
}

/** Repeated every turn so a resident provider sees current workflow policy. */
export const AGENT_WORKFLOW_ROUTING_RULES =
  "<workflow_routing>\n" +
  "Do not guess a skill from keywords, improvise a known workflow, or ask for an org, " +
  "repository, or account identifier when an activated procedure and trusted gateway can resolve " +
  "it from the authenticated workspace. For recurring or scheduled work, use the trusted " +
  "automation_list / automation_create / automation_update / automation_run_now / automation_history / " +
  "automation_delete tools for UseAgent automations; only discuss external scheduler products when " +
  "the user explicitly asks about those products.\n" +
  "</workflow_routing>\n\n";

export const AGENT_SKILL_DISCOVERY_RULES =
  "<skill_discovery>\n" +
  "When no exact explicit skill is already active, before any non-trivial organization " +
  "workflow: if a listed skill_catalog entry fits by meaning, call skill_activate with its exact " +
  "id directly. Call skills_list only when no listed entry fits, then activate the best-fitting " +
  "procedure by its exact returned id before acting.\n" +
  "</skill_discovery>\n\n";

function productFanoutRoutingRules(
  ctx: TurnPromptContext,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const tools = executionCapabilities.facilities.tools;
  const gatewayAvailable =
    tools.availability === "ready" && tools.access.kind === "useagent_gateway";
  const productFanoutAvailable = gatewayAvailable && ctx.origin === null &&
    productChildThreadsEnabled(env);
  if (!productFanoutAvailable) return "";
  return "<delegation_routing>\n" +
    "For requested fan-out, delegation, parallel agents, or user-visible child sessions, you MUST use the trusted child_session_create_many tool (durable, visible sessions). " +
    "Even without an explicit request, you MUST use child_session_create_many for at least two substantial independent workstreams where concurrency helps and progress should stay visible (including multi-subject research or comparison requests). " +
    "Keep small, sequential, approval-bound, destructive, or conflicting work in the parent. " +
    "Do not claim completion until child_session_gather shows the relevant children settled; read bounded child_session_events and synthesize. " +
    "Do not busy-poll: if children are still running, report that honestly. " +
    "Native harness subagents are only for internal decomposition when explicitly requested or inside one child's task, never as a substitute for user-visible fan-out.\n" +
    "</delegation_routing>\n\n";
}

/** A port the agent serves inside its sandbox is unreachable as localhost from
 * the user's browser; the product bridges it. Tell the agent the URL to print. */
function servedPortsContext(
  ctx: TurnPromptContext,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const origin = env.FRONTEND_ORIGIN?.trim();
  if (executionCapabilities.runtime !== "sandbox" || !ctx.threadId || !origin) return "";
  return "<served_ports>\n" +
    "Nothing you serve inside the workspace is reachable by the user as localhost. A server " +
    `listening on port N (bind it to 0.0.0.0) opens for the user at ${portProxyUrl(origin, ctx.threadId, "N")} ` +
    "with N replaced by the real port. When you start a dev server, serve a directory or " +
    "expose a preview, print that URL instead of a localhost link.\n" +
    "</served_ports>\n\n";
}

/** Claude Code is offered no background commands (provider-gateway/claude-run-policy.ts), and the
 *  runtime ends its idle process two minutes after a turn with all it started, detached or not;
 *  a listening server holds that off for some hours. An older chat keeps the tool text it began
 *  with, so the rule also corrects that. What the desktop or the chat's terminal starts is not the
 *  agent's, but the terminal's shell can end with its connection, and an idle workspace pauses or
 *  stops with all its programs. */
function leftRunningRules(ctx: TurnPromptContext, executionCapabilities: ExecutionCapabilitySnapshot): string {
  if (!ctx.engine || canonicalEngine(ctx.engine) !== "claude" || executionCapabilities.runtime !== "sandbox") return "";
  return "<programs_left_running>\n" +
    "A program you start with & (nohup, setsid and tmux included) may be stopped about two minutes after your " +
    "reply; a server listening on a port can stay up longer. So never tell the user that a program keeps running " +
    "or that a window you opened stays open. run_in_background is not available, even if a tool's text offers " +
    "it. Run long work in the foreground with a timeout long enough for it: more than 10 minutes is allowed, " +
    "even if a tool's text says otherwise. A program the user wants to keep using they start themselves, from the " +
    "workspace's desktop, or in the chat's terminal, where it may end when that terminal closes or reconnects. An " +
    "idle workspace can pause or stop. If they will work in such a program, tell them to save before they leave " +
    "and that they may have to start it again.\n" +
    "</programs_left_running>\n\n";
}

/** Content hashes of the preamble blocks a native session holds: the fixed rule
 * blocks, the skill catalog page, the bot roster, the resource access snapshot,
 * the owning bot assignment, and bounded keys of recalled memory facts already
 * delivered in this session. Stored with the run that delivered them; legacy
 * rows may omit optional fields. */
export interface PreambleHashes {
  readonly rules: string;
  readonly catalog: string;
  readonly bots?: string;
  readonly resources?: string;
  readonly botIdentity?: string;
  readonly memoryKeys?: readonly string[];
}

function gatewayToolsReachable(executionCapabilities: ExecutionCapabilitySnapshot): boolean {
  const tools = executionCapabilities.facilities.tools;
  return tools.availability === "ready" && tools.access.kind === "useagent_gateway";
}

/** Bots are reachable only through the gateway tools; a turn that cannot reach
 * them (no gateway, or an internal origin such as Slack) must not be told to use them. */
function botsReachable(ctx: TurnPromptContext, executionCapabilities: ExecutionCapabilitySnapshot): boolean {
  return gatewayToolsReachable(executionCapabilities) && ctx.origin === null;
}

/** The blocks a resumed session is sent only when they changed since it last
 * received them. The skill discovery rule belongs to the rules unless a pinned
 * skill governs the turn, which also replaces the catalog. Workflow and skill
 * discovery rules are omitted when the session cannot reach gateway tools. */
function preambleBlocks(
  ctx: TurnPromptContext,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly rules: string;
  readonly catalog: string;
  readonly bots: string;
  readonly resources: string;
  readonly botIdentity: string;
} {
  const gatewayReachable = gatewayToolsReachable(executionCapabilities);
  return {
    rules: executionCapabilityPrompt(executionCapabilities) +
      (gatewayReachable ? AGENT_WORKFLOW_ROUTING_RULES : "") +
      productFanoutRoutingRules(ctx, executionCapabilities, env) +
      servedPortsContext(ctx, executionCapabilities, env) +
      leftRunningRules(ctx, executionCapabilities) +
      (gatewayReachable && !ctx.skillContext ? AGENT_SKILL_DISCOVERY_RULES : ""),
    catalog: ctx.skillContext ? "" : (ctx.skillCatalogContext ?? ""),
    bots: botsReachable(ctx, executionCapabilities) ? (ctx.botContext ?? "") : "",
    resources: ctx.resourceContext ?? "",
    botIdentity: ctx.botIdentity ?? "",
  };
}

const preambleHash = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 32);

function mergePreambleMemoryKeys(
  prior: readonly string[] | undefined,
  current: readonly string[],
): readonly string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const key of [...(prior ?? []), ...current]) {
    if (!key) continue;
    if (seen.has(key)) {
      const idx = merged.indexOf(key);
      if (idx >= 0) merged.splice(idx, 1);
    } else {
      seen.add(key);
    }
    merged.push(key);
  }
  return merged.slice(-MAX_PREAMBLE_MEMORY_KEYS);
}

/**
 * The preamble hashes a session holds once this turn's prompt is delivered.
 * On a resumed turn that intentionally skips catalog prefill (empty catalog
 * with no pinned skill), preserve the session's held catalog hash so the next
 * turn on the same topic does not re-send the page.
 */
export function turnPreambleHashes(
  ctx: TurnPromptContext,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>> = process.env,
  resumed = false,
): PreambleHashes {
  const blocks = preambleBlocks(ctx, executionCapabilities, env);
  const catalog =
    resumed && !ctx.skillContext && blocks.catalog === "" && ctx.priorPreamble?.catalog
      ? ctx.priorPreamble.catalog
      : preambleHash(blocks.catalog);
  const currentKeys = ctx.recalledMemory?.entries.map((entry) => entry.key) ?? [];
  const memoryKeys = mergePreambleMemoryKeys(
    resumed ? ctx.priorPreamble?.memoryKeys : undefined,
    currentKeys,
  );
  return {
    rules: preambleHash(blocks.rules),
    catalog,
    bots: preambleHash(blocks.bots),
    resources: preambleHash(blocks.resources),
    ...(blocks.botIdentity ? { botIdentity: preambleHash(blocks.botIdentity) } : {}),
    ...(memoryKeys.length > 0 ? { memoryKeys } : {}),
  };
}

/**
 * Compose the exact text sent to an engine for one turn. Fresh sessions receive
 * reconstructed thread history and global rules. Resumed sessions receive the
 * thread turns their native history lacks, the rule blocks, skill catalog, bot
 * roster, and resource snapshot only when they changed since the session last
 * received them (priorPreamble), then the per-turn skill, upload, and memory
 * context before the user's prompt. Validated native commands are delivered
 * byte-verbatim.
 */
export function composeTurnPrompt(
  ctx: TurnPromptContext,
  resumed: boolean,
  executionCapabilities: ExecutionCapabilitySnapshot,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (ctx.commandName) return ctx.prompt;
  const gatewayReachable = gatewayToolsReachable(executionCapabilities);
  // Memory works through the same gateway tools on every origin (automations and
  // handoffs included); a session without them is told so rather than left to
  // invent a memory file in the sandbox. Said once per session with the operating
  // rules: a resumed session still holds it, and only the recalled facts change.
  const memoryRules = ctx.memoryEnabled ? (gatewayReachable ? MEMORY_TURN_GUIDANCE : MEMORY_TURN_GUIDANCE_NO_TOOLS) : "";
  const blocks = preambleBlocks(ctx, executionCapabilities, env);
  const held = resumed ? ctx.priorPreamble : null;
  const memoryContext = ctx.recalledMemory
    ? renderNovelMemoryContext(
        {
          rendered: "",
          renderedEntries: ctx.recalledMemory.entries,
          degraded: ctx.recalledMemory.degraded,
        },
        new Set(held?.memoryKeys ?? []),
      ).rendered
    : "";
  const perTurn =
    (held?.rules === preambleHash(blocks.rules) ? "" : blocks.rules) +
    (held?.bots === preambleHash(blocks.bots) ? "" : blocks.bots) +
    (ctx.skillContext ?? "") +
    (blocks.catalog && held?.catalog !== preambleHash(blocks.catalog) ? blocks.catalog : "") +
    (held?.resources === preambleHash(blocks.resources) ? "" : blocks.resources) +
    (ctx.inputContext ?? "") +
    (held?.botIdentity === preambleHash(blocks.botIdentity) ? "" : blocks.botIdentity) +
    ctx.turnContext +
    memoryContext +
    (ctx.workspaceNotice ?? "");
  const prefix = resumed
    ? (ctx.unseenTurnsContext ?? "") + perTurn
    : operatingRulesPrompt(executionCapabilities) + memoryRules + ctx.bootstrapContext + perTurn;
  return `${prefix}<current_user_request>\n${ctx.prompt}\n</current_user_request>`;
}

/**
 * The adapter-side compose: waits for the context the worker gathers while the
 * sandbox is prepared, records what was recalled, then composes. It also notes
 * the preamble the session will hold, which the delivery stamp stores; a native
 * command sends none, so the next turn sends the blocks again (a compaction may
 * have dropped them).
 */
export async function composeRunTurnPrompt(
  ctx: EngineRunContext,
  resumed: boolean,
  executionCapabilities: ExecutionCapabilitySnapshot,
): Promise<string> {
  if (ctx.pendingTurnContext) {
    const ready = await ctx.pendingTurnContext;
    Object.assign(ctx, ready.parts);
    await ready.recordRetrieval();
  }
  ctx.signal.throwIfAborted();
  ctx.deliveredPreamble = ctx.commandName
    ? null
    : turnPreambleHashes(ctx, executionCapabilities, process.env, resumed);
  return composeTurnPrompt(ctx, resumed, executionCapabilities);
}
import type { ExecutionCapabilitySnapshot } from "@useagent/agent-harness/canonical";
import type { EngineId } from "../db/schema";
import { canonicalEngine } from "./engine-alias";
import type { EngineRunContext } from "./types";
import { executionCapabilityPrompt } from "./execution-capabilities";
import { portProxyUrl } from "../runs/port-proxy-url";
