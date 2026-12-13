/**
 * The run/step WIRE CONTRACT — the exact snake_case shapes the useAgent backend
 * serializes (`backend/src/runs/repo.ts` `toRun`/`toStep`) and every client reads.
 *
 * ONE definition so the backend serializer and the React UI cannot drift: the
 * backend `satisfies` these types at its serializer return sites, `db/schema.ts`
 * derives its column unions from them, and the UI imports them instead of
 * hand-copying. Types plus one tiny pure parser here; the accepted sets
 * (`wire-sets.ts`), the run/step decoders (`wire-decode.ts`) and the bot
 * constants (`wire-bots.ts`) sit beside it and are re-exported from this file.
 * No runtime deps, no React/Node/provider imports. Packages never import apps,
 * so this is the ground-truth home the backend consumes.
 */

import { asRecord } from "./record";
import type { ApiRunSummaryBase } from "./wire-decode";
import type {
  EngineId,
  MemoryScope,
  NativeChildSummaryStatus,
  PermissionMode,
  RunFailureKind,
  RunLocation,
  RunStatus,
  StepKind,
} from "./wire-sets";

export {
  ENGINE_IDS,
  MEMORY_SCOPES,
  NATIVE_CHILD_SUMMARY_STATUSES,
  PERMISSION_MODES,
  RUN_FAILURE_KINDS,
  RUN_LOCATIONS,
  RUN_STATUSES,
  STEP_KINDS,
  type EngineId,
  type MemoryScope,
  type NativeChildSummaryStatus,
  type PermissionMode,
  type RunFailureKind,
  type RunLocation,
  type RunStatus,
  type StepKind,
} from "./wire-sets";
export {
  decodeApiRun,
  decodeApiRunLifecycle,
  decodeApiRunSummary,
  decodeApiStep,
  decodeThreadOutlineTurn,
} from "./wire-decode";
export {
  BOT_AVATAR_ICONS,
  BOT_AVATAR_TONES,
  BOT_STATES,
  botHandle,
  type BotAvatarIcon,
  type BotAvatarTone,
  type BotState,
} from "./wire-bots";

// ── Leaf wire shapes referenced by ApiRun ────────────────────────────────────

/** A run's per-repo target: clean "owner/name" + the chosen branch (null = the
 *  repo's default branch). The stored ":branch" encoding never reaches the wire. */
export interface RepoRef {
  /** "owner/name". */
  repo: string;
  /** Explicit branch to clone, or null for the repo's default branch. */
  branch: string | null;
}

/** Where a resource came from and how it was authorized. */
export type RunIntakeSource = "web" | "api" | "slack" | "automation";

export type ResourceKind = "code.repository" | "code.change" | "thread" | "file" | "web.page";

export type ResourceCapability =
  | "content.read"
  | "code.checkout"
  | "change.read"
  | "change.checks.read"
  | "deployment.read"
  | "thread.read"
  | "file.read"
  | "page.read";

export interface ResourceProvenance {
  readonly source: "explicit" | "user_text" | "legacy_parent";
  readonly channel: RunIntakeSource;
  readonly raw: string;
  readonly start: number | null;
  readonly end: number | null;
}

export interface GitHubRepositoryLocator {
  readonly type: "github.repository";
  readonly repository: string;
  readonly revision: string | null;
}

export interface GitHubPullRequestLocator {
  readonly type: "github.pull_request";
  readonly repository: string;
  readonly number: number;
  readonly revision: string | null;
}

export interface FileLocator {
  readonly type: "file";
  readonly id: string;
  readonly name: string | null;
}

export interface ThreadLocator {
  readonly type: "thread";
  readonly id: string;
}

export interface WebPageLocator {
  readonly type: "web.page";
  readonly url: string;
}

interface RunResourceBase {
  readonly provider: string;
  readonly capabilities: readonly ResourceCapability[];
  readonly provenance: readonly ResourceProvenance[];
}

export interface GitHubRepositoryResource extends RunResourceBase {
  readonly kind: "code.repository";
  readonly provider: "github";
  readonly locator: GitHubRepositoryLocator;
}

export interface GitHubPullRequestResource extends RunResourceBase {
  readonly kind: "code.change";
  readonly provider: "github";
  readonly locator: GitHubPullRequestLocator;
}

export interface FileResource extends RunResourceBase {
  readonly kind: "file";
  readonly locator: FileLocator;
}

export interface ThreadResource extends RunResourceBase {
  readonly kind: "thread";
  readonly provider: "useagent";
  readonly locator: ThreadLocator;
}

export interface WebPageResource extends RunResourceBase {
  readonly kind: "web.page";
  readonly locator: WebPageLocator;
}

/** Typed resources accepted for a run and serialized as `resolved_resources`. */
export type RunResource =
  | GitHubRepositoryResource
  | GitHubPullRequestResource
  | ThreadResource
  | FileResource
  | WebPageResource;

/** Client-selected resource identity. Capabilities, provenance, and mutable
 * provider revisions are always resolved by the server at run intake. */
export type RunResourceSelection =
  | Omit<GitHubRepositoryResource, "capabilities" | "provenance">
  | Omit<GitHubPullRequestResource, "capabilities" | "provenance">
  | Omit<ThreadResource, "capabilities" | "provenance">
  | Omit<FileResource, "capabilities" | "provenance">
  | Omit<WebPageResource, "capabilities" | "provenance">;

/** One inbound attachment on a run's user turn (Slack files or a browser upload),
 *  serialized as `uploads`. Bytes come from `/api/uploads/:id/content`. */
export interface RunUpload {
  readonly id: string;
  readonly name: string;
  readonly content_type: string;
  readonly size_bytes: number;
  readonly created_at: string;
}

/** Where a turn arrived from when it was not typed in the product: the connector
 *  (`slack`), the sender's display name and avatar as that channel showed them at
 *  ingress (fetched server-side, never by the browser), and the message's
 *  permalink there. Null or absent for turns typed in the product. */
export interface RunConnector {
  readonly source: string;
  readonly sender_name: string | null;
  readonly sender_avatar_url: string | null;
  readonly permalink: string | null;
  /** The kind of conversation the turn arrived from (Slack: a DM, a group DM,
   *  a channel or a private channel). Absent on rows stamped before it existed;
   *  the web then reads the kind off the permalink. */
  readonly channel_kind?: "dm" | "group_dm" | "channel" | "private_channel" | null;
  /** The channel's name without the leading #, once looked up; null for DMs,
   *  group DMs and channels the workspace token cannot describe. */
  readonly channel_name?: string | null;
}

// ── Runs + steps (GET /api/runs, GET /api/runs/:id?thread=1) ──────────────────

export interface ApiStep {
  id: string;
  run_id: string;
  idx: number;
  kind: StepKind;
  label: string;
  chip: string | null;
  code_json: string | null;
  created_at: string;
}

/** Structured failure metadata for a failed run (e.g. a provider usage/rate
 *  limit and its reset timestamp when known). Tolerant: absent or null on older
 *  backends, non-failed runs, or unclassified failures. */
export interface RunFailureInfo {
  readonly kind: RunFailureKind;
  /** ISO-8601 timestamp when the provider says the limit resets, or null if unknown. */
  readonly reset_at: string | null;
}

export interface ApiRun {
  id: string;
  org_id: string | null;
  user_id: string | null;
  /** Durable project identity. Null means an independent, unfiled thread. */
  project_id?: string | null;
  prompt: string;
  model: string;
  /** The reasoning effort the run was accepted with; null runs on the runtime's
   *  default. Tolerant: an older backend omits it. */
  reasoning_effort?: string | null;
  engine: EngineId;
  status: RunStatus;
  summary: string | null;
  /** Structured failure metadata for a failed run (usage limit + reset time). */
  failure?: RunFailureInfo | null;
  duration_ms: number | null;
  parent_run_id: string | null;
  /** True when this run is a GATEWAY CHILD SESSION - a deferred serial thread turn
   *  the parent agent spawned via child_session_create. The conversation folds
   *  these under the parent turn's subagent group instead of rendering a top-level
   *  user turn. `parent_run_id` alone cannot tell them apart - replies set it too. */
  child_session: boolean;
  thread_id: string;
  /** The run's place in its thread, assigned at acceptance under the thread's
   *  lock: the lossless order clients sort a thread by (`created_at` loses its
   *  microseconds on the wire). Absent only from a backend that predates it;
   *  rows from before the column report 0 and sort by `created_at` among
   *  themselves. */
  thread_seq?: number;
  /** The engine's own native session id (opencode `ses_*`), when one was recorded.
   *  The thread's latest non-null value deep-links the Live tab into that session. */
  engine_session_id: string | null;
  /** The provider sandbox this run executed on (null before provisioning, for
   *  sandbox-less engines, and once the box is released). */
  sandbox_id: string | null;
  /** The sandbox provider the run was bound to at acceptance ("daytona", "cube",
   *  "box" or "local"); absent from an older backend, null while unbound. */
  sandbox_provider?: string | null;
  /** Legacy single-repo mirror (= repos[0] ?? null), clean "owner/name". */
  repo: string | null;
  /** GitHub repos this thread works in (each clean "owner/name"); [] = bare workdir.
   *  Any per-repo branch lives in `repo_specs`, not here. */
  repos: string[];
  /** Per-repo target the run actually clones: clean repo + chosen branch (null =
   *  default). Decoded from the stored refs so replay reports the SAME branch. */
  repo_specs: RepoRef[];
  /** Typed resources accepted for this run. [] for legacy runs/callers. */
  resolved_resources: RunResource[];
  /** Which team-memory pool this run reads/writes (default "org"). */
  memory_scope: MemoryScope;
  /** The permission policy this run was started with. Absent only on rows from
   *  a backend that predates the field; the server always reports it. */
  permission_mode?: PermissionMode;
  /** Where the thread was asked to run ("local" is the person's machine). Null
   *  on rows from before the choice existed; absent from an older backend. */
  run_location?: RunLocation | null;
  /** Pinned skill revision this run loaded (null when none). Immutable: links a
   *  historical run to the EXACT skill version/hash it used. */
  skill_id: string | null;
  skill_version: number | null;
  skill_content_hash: string | null;
  /** Inbound attachments the user sent with this turn, claimed by the run. [] =
   *  none. Rendered on the user's bubble; bytes via `/api/uploads/:id/content`. */
  uploads: RunUpload[];
  /** The connector this turn arrived through, when it was not typed in the
   *  product. Tolerant: an older backend omits it. */
  connector?: RunConnector | null;
  created_at: string;
  updated_at: string;
  steps: ApiStep[];
}

/** Minimal exact-run lifecycle projection used to reconcile missed invalidations. */
export interface ApiRunLifecycle {
  readonly id: string;
  readonly thread_id: string;
  readonly status: RunStatus;
  readonly cancelled: boolean;
}


/** One ENGINE-NATIVE subagent execution projected for navigation surfaces
 *  (execution graph `mode='native_child'`). INSPECT-ONLY: it has no run of its
 *  own and is never messageable - the UI deep-links into the parent session's
 *  agent detail surface instead of treating it as a thread. */
export interface ApiNativeChildSummary {
  execution_id: string;
  /** The parent turn (run) whose harness execution spawned this child. */
  run_id: string;
  provider: string;
  native_session_id: string;
  /** Spawn title from the canonical `child.started` event, when recorded. */
  title: string | null;
  status: NativeChildSummaryStatus;
  started_at: string | null;
}

/** Compact projection for navigation/dashboard surfaces (`listRunSummaries`).
 *  Root fields preserve thread identity and compatibility. `latest_*` projects
 *  the newest turn so callers can render and rank the thread's current state. */
export type ApiRunSummary = ApiRunSummaryBase & {
  latest_run_id: string;
  latest_status: RunStatus;
  /** Durable run.cancel intent for latest_run_id. */
  latest_cancelled?: boolean;
  latest_created_at: string;
  latest_updated_at: string;
  /** Bounded, newest-first ENGINE-NATIVE child executions across the thread
   *  (inspect-only sidebar projection). Omitted when the thread has none. */
  native_children?: readonly ApiNativeChildSummary[];
  /** Total native children in the thread (>= native_children.length). */
  native_children_total?: number;
};

/** One turn's skeleton in a thread outline (`GET /api/runs/:id/thread-outline`):
 *  just enough to order the thread and size a placeholder row - no prompt, no
 *  summary text, no step bodies. Powers windowed initial loading: the client
 *  renders unloaded turns from this and fetches full `ApiRun`s on demand. */
export interface ApiThreadOutlineTurn {
  id: string;
  status: RunStatus;
  /** Number of durable steps the run holds (feeds the placeholder height estimate). */
  step_count: number;
  /** Whether the run settled with a summary (an answer block will render). */
  has_summary: boolean;
  created_at: string;
}

// ── Native-event lane (event: native on GET /api/runs/:id/events) ─────────────

/** Wire schema version for {@link NativeFrame}. Bumped on the backend when the
 *  frame shape changes; older frames upcast, newer parse best-effort (additive). */
export const NATIVE_SCHEMA_VERSION = 1;

export interface NativeFrameIds {
  readonly sessionId: string | null;
  readonly parentSessionId: string | null;
  readonly messageId: string | null;
  readonly partId: string | null;
  readonly callId: string | null;
}

/** A versioned native-event frame. `eventId` is the stable dedupe key (one per
 *  native part / lifecycle row); `seq` is the monotonic per-run cursor. A part
 *  revision re-emits the SAME `eventId` with a HIGHER `seq` — consumers key by
 *  `eventId` and keep the largest `seq`. `payload` is bounded and may be an
 *  `{ _unparseable, _bytes }` marker for over-cap capture, so treat it as unknown. */
export interface NativeFrame {
  readonly schemaVersion: number;
  readonly eventId: string;
  readonly seq: number;
  readonly provider: string;
  readonly eventType: string;
  readonly native: NativeFrameIds;
  readonly payload: unknown;
}

const readString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/**
 * Parse an SSE `native` frame payload into a {@link NativeFrame}, or null if it is
 * malformed. A missing/invalid `schemaVersion` is treated as v1; a newer version
 * is accepted best-effort (fields are additive). `eventId`/`seq`/`eventType` are
 * required; a missing `provider` defaults to "opencode".
 */
export function parseNativeFrame(raw: unknown): NativeFrame | null {
  const o = asRecord(raw);
  if (!o) return null;
  const eventId = readString(o.eventId);
  const eventType = readString(o.eventType);
  const seq = typeof o.seq === "number" ? o.seq : null;
  if (eventId === null || eventType === null || seq === null) return null;

  const native = asRecord(o.native);
  const schemaVersion =
    typeof o.schemaVersion === "number" ? o.schemaVersion : NATIVE_SCHEMA_VERSION;
  return {
    schemaVersion,
    eventId,
    seq,
    provider: readString(o.provider) ?? "opencode",
    eventType,
    native: {
      sessionId: native ? readString(native.sessionId) : null,
      parentSessionId: native ? readString(native.parentSessionId) : null,
      messageId: native ? readString(native.messageId) : null,
      partId: native ? readString(native.partId) : null,
      callId: native ? readString(native.callId) : null,
    },
    payload: o.payload,
  };
}

// ── Session command catalog (native "/" commands) ────────────────────────────

/** One entry in a native session's slash-command catalog, normalized across
 *  engines (opencode's /command and ACP's available_commands_update). `input` is
 *  an optional argument hint. */
export interface CommandCatalogEntry {
  readonly name: string;
  readonly description?: string | null;
  readonly input?: string | null;
}

/** The authoritative command catalog for a specific native session, read from the
 *  durable canonical stream. `commands` is [] when the session advertised none;
 *  `revision` is the latest `commands.updated` deliverySeq (the catalog snapshot
 *  id) a native-command intent is authorized against. */
export interface SessionCommandCatalog {
  readonly commands: readonly CommandCatalogEntry[];
  readonly revision: number;
}
