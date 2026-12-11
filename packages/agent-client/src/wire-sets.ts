/**
 * The accepted sets of the run/step wire contract (statuses, step kinds, memory
 * scopes, permission modes, run locations, engine ids, native child statuses).
 * A leaf module with no imports, so `wire-decode.ts` can build its lookup sets
 * at load time while `wire.ts` re-exports these names unchanged.
 */

// ── Accepted sets at every API boundary ──────────────────────────────────────

export const RUN_STATUSES = ["queued", "running", "completed", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Structured failure classification persisted on failed runs. */
export const RUN_FAILURE_KINDS = ["transient", "usage_limit", "provider"] as const;
export type RunFailureKind = (typeof RUN_FAILURE_KINDS)[number];

export const STEP_KINDS = ["command", "file", "task", "done"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** Which team-memory pool a run reads/writes (default "org"). */
export const MEMORY_SCOPES = ["org", "personal"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

/**
 * The permission policy a run was started with: what its resident runtime may
 * do without asking. The last four are the runtime's own modes (Guard is
 * "approval-required"; Guard with edits auto-applied is "auto-accept-edits");
 * "read-only" is Guard plus the control plane refusing every command and file
 * change, so the run can look but never write.
 */
export const PERMISSION_MODES = [
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * Where a thread was asked to run, chosen on its root run: "local" is the
 * person's connected machine, "cloud" the hosted provider. Absent means the
 * cloud; a reply inherits its thread's.
 */
export const RUN_LOCATIONS = ["cloud", "local"] as const;
export type RunLocation = (typeof RUN_LOCATIONS)[number];

/**
 * Which harness executes a run. `mock` is the scripted trace; `chat` is the
 * no-sandbox conversational path; the agent engines (opencode / claude / codex)
 * execute inside the per-thread sandbox. `daytona` / `claude-sdk` are legacy ids
 * kept so pre-consolidation rows still resolve (aliased in the registry).
 * THE single source of truth for the `EngineId` union —
 * `db/schema.ts` and the frontend engine picker both derive from this const.
 */
export const ENGINE_IDS = [
  "mock",
  "opencode",
  "claude",
  "codex",
  "pi",
  "chat",
  "daytona",
  "claude-sdk",
] as const;
export type EngineId = (typeof ENGINE_IDS)[number];

/** Execution-graph statuses a native child summary can carry (mirrors the
 *  backend `agent_executions.status` enum). */
export const NATIVE_CHILD_SUMMARY_STATUSES = [
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
] as const;
export type NativeChildSummaryStatus = (typeof NATIVE_CHILD_SUMMARY_STATUSES)[number];
