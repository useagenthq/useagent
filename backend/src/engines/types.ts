import type { PermissionMode, RunLocation } from "@useagent/agent-client/wire";
import type { EngineId, StepKind } from "../db/schema";
import type { TimingSpanEnd } from "../runs/run-timing";
import type { RunResource } from "../resources/types";
import type { ExpectedSandboxBinding } from "../sandboxes/expected-binding";
import type { SandboxHandle } from "../sandboxes/provider";
import type {
  HarnessSession,
  ProviderSessionBinding,
} from "@useagent/agent-harness/canonical";

import type { PreambleHashes } from "./turn-prompt";
import type { RecalledMemoryContext } from "../memory/memory-block";

export {
  AGENT_OPERATING_RULES,
  AGENT_SKILL_DISCOVERY_RULES,
  AGENT_WORKFLOW_ROUTING_RULES,
  composeRunTurnPrompt,
  composeTurnPrompt,
  operatingRulesPrompt,
} from "./turn-prompt";

/** The worker's gathered prompt context for one turn. */
export interface PendingTurnContext {
  readonly parts: Pick<
    EngineRunContext,
    | "bootstrapContext"
    | "unseenTurnsContext"
    | "turnContext"
    | "recalledMemory"
    | "resourceContext"
    | "skillCatalogContext"
    | "botContext"
    | "botIdentity"
    | "engine"
  >;
  /** Durably record what was recalled; called just before the prompt is composed. */
  recordRetrieval(): Promise<void>;
}

// ---------------------------------------------------------------------------
// The pluggable engine layer. Every harness (Claude Agent SDK, Codex CLI,
// OpenCode) implements `EngineAdapter` and maps its own native event stream
// onto the SAME step/summary contract the scripted `mock` worker emits — so the
// frontend renders all engines identically from the durable event log.
// ---------------------------------------------------------------------------

/** A single trace step an engine emits. Mirrors the persisted step wire shape
 *  minus the server-assigned fields (id, idx, created_at). `code_json` is any
 *  JSON payload — the worker serializes it. */
export interface EmitStep {
  kind: StepKind; // 'command' | 'file' | 'task' | 'done'
  label: string;
  chip?: string | null;
  code_json?: unknown;
}

/** The classification of a live turn-stream delta. Omitted/undefined = answer
 *  text (the default). "reasoning" = provider thinking, surfaced as a subdued
 *  live "Thinking" affordance ahead of the answer. */
export type DeltaKind = "reasoning";

export interface RunInputFile {
  readonly id: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly storageKey: string;
  readonly sandboxPath: string;
}

/** Everything an adapter needs to execute one run and stream it into the log. */
export interface EngineRunContext {
  runId: string;
  /** The run's prompt, verbatim — adapters must pass ANY prompt through. */
  prompt: string;
  /** Reconstructed prior-thread context, injected ONLY into a FRESH native
   *  session — a resumed session already holds this history natively. Empty for a
   *  root run. Compose via {@link composeTurnPrompt}, never by hand. */
  bootstrapContext: string;
  /** Prior thread turns that failed before any engine ran, injected ONLY into a
   *  RESUMED session (its native history lacks them; a fresh session gets them
   *  through bootstrapContext). "" or absent when there are none. */
  unseenTurnsContext?: string;
  /** Fresh per-turn reference material (team memory today, knowledge later),
   *  already framed as reference-only (never instructions). Injected on EVERY
   *  turn — fresh AND resumed — so a continuing conversation still sees newly
   *  recalled memory. Never echoed as the user's text; the stored `prompt` stays
   *  the user's raw words. Compose via {@link composeTurnPrompt}. */
  turnContext: string;
  /** Structured recalled memory for session-level deduplication on resumed turns. */
  recalledMemory?: RecalledMemoryContext | null;
  /** Whether team memory is configured for this run, so the turn prompt can say
   *  how the memory tools work (or that there are none on this turn). */
  memoryEnabled?: boolean;
  /** Server-authored connected inventory status and run-bound resource facts.
   *  Sent on fresh turns, and on resumed turns only when changed since the
   *  session last received it (priorPreamble). It is reference data, not
   *  authorization: only resolvedResources grants capabilities. */
  resourceContext?: string;
  /** Pinned-skill instructions for THIS run — the run's selected SKILL.md,
   *  already frame-wrapped as authoritative instructions ("" when no skill). A
   *  skill is per-RUN, so like {@link turnContext} it is injected on EVERY turn
   *  (fresh AND resumed) — this turn's selected skill, never re-derived from the
   *  resumed session's history. SEPARATE from the user's clean `prompt`. Compose
   *  via {@link composeTurnPrompt}. */
  skillContext?: string;
  /** Org-scoped skill/playbook metadata for semantic selection when this turn has
   *  no pinned skill. Data-only, never procedure bodies. The model may choose a
   *  fitting id from it, but still MUST call skill_activate before following any
   *  procedure. Empty when unavailable or unnecessary. */
  skillCatalogContext?: string;
  /** Controller-only bot roster and delegation policy. Empty for bot-owned turns,
   *  chat-engine turns, commands, and when bots or handoffs are unavailable. */
  botContext?: string;
  /** Owning bot assignment (<bot_assignment>) for bot-owned threads; deduplicated
   *  by hash across resumed turns so unchanged rules are not resent every turn. */
  botIdentity?: string;
  /** The run's engine, for a prompt rule that is true of one engine only. */
  engine?: EngineId;
  /** Trusted descriptors for user uploads claimed by this run. Adapters copy
   * the bytes into sandboxPath before dispatch; only paths and metadata enter
   * the model context. */
  inputFiles?: readonly RunInputFile[];
  /** Structured, control-plane-authored file references for this turn. */
  inputContext?: string;
  /** Set when a fresh sandbox replaced the one the thread used before; composed
   *  right after {@link turnContext}. */
  workspaceNotice?: string;
  /** Prompt-only context the worker gathers while the sandbox is prepared.
   *  {@link composeRunTurnPrompt} awaits it and fills the fields above; absent
   *  when they are already final. A gathering error rejects it. */
  pendingTurnContext?: Promise<PendingTurnContext>;
  /** Preamble hashes the resumed session last received (stored with its run). */
  priorPreamble?: PreambleHashes | null;
  /** Preamble hashes this turn leaves the session holding, stored on delivery. */
  deliveredPreamble?: PreambleHashes | null;
  /** Isolated working directory (already created) — the ONLY place an engine
   *  may touch the filesystem. Never the repo itself. */
  workdir: string;
  /** The conversation this run belongs to (== runId for a root run). Lets an
   *  adapter keep per-thread state — e.g. the daytona engine reuses one cloud
   *  sandbox across a thread's turns instead of provisioning per reply. */
  threadId?: string;
  /** The run's resolved organization + user (server-side identity from the run
   *  row). Used ONLY to mint the run-scoped tool-gateway token an adapter injects
   *  into the sandbox (knowledge tools) — never sent as prompt text. Null org →
   *  no identity → the adapter skips gateway wiring (fail closed). */
  orgId?: string | null;
  userId?: string | null;
  /** Where the thread asked to run (the run row's run_location): "local" binds
   *  the person's connected machine and never falls back; anything else is the
   *  hosted provider. */
  runLocation?: RunLocation | null;
  /** Server-owned run origin. Product fan-out policy is never injected into
   * internal eval/canary turns. */
  origin?: string | null;
  /** The run's requested model id (bare Anthropic-style, e.g. "claude-opus-5").
   *  Adapters map it to their provider format and fall back to their own
   *  default when absent/unsupported. */
  model?: string;
  /** The run's reasoning effort where the engine has the seam (Codex, Claude
   *  Code); absent runs on the runtime's default. See runs/reasoning-effort.ts. */
  reasoningEffort?: string;
  /** The GitHub repos this thread works in (each "owner/name"); [] for a bare
   *  workdir. Set on EVERY run in the thread (inherited from the root run) so an
   *  adapter can ensure each clone exists in the workspace before the turn —
   *  idempotently (per repo dir), so a resumed thread keeps its existing clones. */
  repos?: string[];
  /** Typed, authorized resource scope persisted at run acceptance. */
  resolvedResources?: readonly RunResource[];
  /** The engine's native session id recorded by this thread's PREVIOUS turn on
   *  the same engine (from the DB). Present → resume that session explicitly (only
   *  turnContext accompanies the prompt); absent → fresh session (bootstrap +
   *  turnContext). See {@link composeTurnPrompt}. */
  engineSessionId?: string;
  /** Complete durable provider/runtime authority for current rows. Legacy rows
   * may carry only `engineSessionId`; recovery must not infer missing fields. */
  providerSession?: ProviderSessionBinding;
  /** Durable operator-only fence for the exact sandbox binding this run may use. */
  expectedSandbox?: ExpectedSandboxBinding | null;
  /** The permission policy the run was started with (see engines/permission-mode.ts):
   *  the mode the resident runtime is steered with, and for "read-only" the
   *  refusal of every command and file change. Absent only for legacy callers,
   *  which take the operator's configured posture. */
  permissionMode?: PermissionMode;
  /** Set ONLY when this run is a VALIDATED native provider command (its name was checked
   *  against the active session catalog at acceptance). When present, the run's `prompt` is
   *  already the exact `/name args` bytes and {@link composeTurnPrompt} delivers it verbatim
   *  with no injected context. Absent for every ordinary prompt - even one that happens to
   *  start with "/". */
  commandName?: string | null;
  /** The native session the command was AUTHORIZED against at acceptance (fail-closed C3). An
   *  ACP adapter re-checks the LIVE session against this BEFORE sending a command turn: if the
   *  relay regenerated, session/load failed, or session/new returned a different id, the command
   *  is stale and the run is rejected visibly rather than sent to the wrong session. */
  commandSessionId?: string | null;
  /** The provider + catalog snapshot the command was authorized against (fail-closed D4). The
   *  adapter revalidates provider + session + command MEMBERSHIP against the LIVE session catalog
   *  immediately before sending, so a command whose provider changed or that the session no longer
   *  advertises is rejected rather than dispatched. */
  commandProvider?: string | null;
  commandCatalogRevision?: number | null;
  /** Persist the complete provider session atomically with its legacy native-id
   * mirror before dispatch. */
  saveProviderSession?(session: HarnessSession, authEpoch?: string | null): Promise<void>;
  /** Persist the sandbox-clock output baseline after setup, before execution. */
  prepareOutputCapture?(sandbox: SandboxHandle, workdir: string): Promise<void>;
  /** Delivery evidence, separate from session authority: called once the engine
   *  runtime ACCEPTED the composed prompt (the steer returned ok), never on
   *  session binding alone. */
  markPromptDelivered?(): Promise<void>;
  /** Aborted when the run exceeds its timeout; adapters must wire this to their
   *  subprocess / SDK call so a runaway engine is actually killed. */
  signal: AbortSignal;
  /** Append a step to the durable log + push it to SSE subscribers. Resolves to
   *  the persisted step id (undefined if the run vanished mid-flight). */
  emit(step: EmitStep): Promise<string | undefined>;
  /** Replace a previously emitted step's code_json and re-push it to SSE
   *  subscribers (same idx → the UI upserts in place). Lets an adapter surface a
   *  tool call the moment it's invoked and attach its output when it finishes —
   *  KiroCrew's tool_call → tool_result contract on an append-only log. */
  updateStep?(stepId: string, code: unknown): Promise<void>;
  /** Publish a live assistant delta to the run's turn-stream. In-memory and
   *  synchronous (no DB round-trip) so live-typing narration reaches the SSE
   *  before the persisted step does. Optional - adapters with no token stream
   *  simply omit it; the durable step log stays the source of truth. `kind`
   *  "reasoning" tags provider thinking so the UI surfaces it as a subdued live
   *  "Thinking" affordance ahead of the answer text (default/omitted = answer). */
  publishDelta?(delta: string, kind?: DeltaKind): void;
  /** Canonical low-cost liveness pulse for the worker's outer sliding silence
   * watchdog. Adapters call it only for real provider activity that does not
   * already surface as a step, delta, or native frame (for example, an open
   * long-running tool heartbeat). */
  reportActivity?(): void;
  /** Record the run's final assistant text + wall-clock duration. */
  setSummary(summary: string, durationMs: number): void;
  /** Optional per-run stage timer (perf plan Phase 0). Adapters wrap startup
   *  phases (`const end = ctx.timing?.begin("sandbox"); ...; end?.()`) and mark
   *  milestones (`ctx.timing?.mark("dispatch")`). Fire-and-forget diagnostics on
   *  the durable native lane - never on the critical path, never a timeline row,
   *  never carries prompt or credential content. */
  timing?: {
    begin(stage: string): TimingSpanEnd;
    mark(stage: string): void;
    add?(stage: string, durMs: number): void;
  };
}

export interface EngineAdapter {
  readonly id: Exclude<EngineId, "mock">;
  run(ctx: EngineRunContext): Promise<void>;
}

// ---------------------------------------------------------------------------
// Typed harness seam (north star Phase 2 "HarnessAdapter Contract"), Stage-1
// MINIMAL subset: capabilities / cancel / reconcile. This is a provider-neutral
// boundary the product layer can call WITHOUT knowing it is talking to opencode.
// Its existence does NOT mean the agent loop moved out of the sandbox — the
// OpenCode implementation is a thin client over the resident `opencode serve`.
//
// The pure control types moved to `@useagent/agent-harness/control` so a future
// independent consumer can depend on the contract without importing product
// code. They are re-exported here so every existing `../engines/types` import
// keeps working unchanged.
// ---------------------------------------------------------------------------

export type {
  HarnessCapabilities,
  HarnessSessionHandle,
  HarnessCheckpoint,
  HarnessUnsupported,
  HarnessOperationResult,
  HarnessInterimEvent,
  HarnessReconciliation,
  HarnessAdapter,
} from "@useagent/agent-harness/control";
