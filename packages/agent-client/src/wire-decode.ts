/**
 * The run/step boundary decoders of the wire contract. `wire.ts` re-exports
 * every public name, so callers keep importing `@useagent/agent-client/wire`.
 */

import type {
  ApiNativeChildSummary, ApiRun, ApiRunLifecycle, ApiRunSummary, ApiStep,
  ApiThreadOutlineTurn, RepoRef, RunConnector, RunResource, RunSetupMetadata, RunUpload,
} from "./wire";
import {
  ENGINE_IDS, MEMORY_SCOPES, NATIVE_CHILD_SUMMARY_STATUSES, PERMISSION_MODES, RUN_LOCATIONS, RUN_STATUSES, STEP_KINDS,
  type EngineId, type MemoryScope, type NativeChildSummaryStatus, type PermissionMode, type RunLocation, type RunStatus, type StepKind,
} from "./wire-sets";
import { asRecord } from "./record";

export type ApiRunSummaryBase = Pick<
  ApiRun,
  | "id"
  | "prompt"
  | "model"
  | "engine"
  | "status"
  | "summary"
  | "duration_ms"
  | "project_id"
  | "repo"
  | "repos"
  | "repo_specs"
  | "connector"
  | "created_at"
  | "updated_at"
>;

// ── Run/step boundary decoders ──────────────────────────────────────────────

const RUN_STATUS_SET: ReadonlySet<string> = new Set(RUN_STATUSES);
const STEP_KIND_SET: ReadonlySet<string> = new Set(STEP_KINDS);
const ENGINE_ID_SET: ReadonlySet<string> = new Set(ENGINE_IDS);
const MEMORY_SCOPE_SET: ReadonlySet<string> = new Set(MEMORY_SCOPES);
const PERMISSION_MODE_SET: ReadonlySet<string> = new Set(PERMISSION_MODES);
const RUN_LOCATION_SET: ReadonlySet<string> = new Set(RUN_LOCATIONS);
const RESOURCE_CAPABILITY_SET: ReadonlySet<string> = new Set([
  "content.read",
  "code.checkout",
  "change.read",
  "change.checks.read",
  "deployment.read",
  "thread.read",
  "file.read",
  "page.read",
]);
const INTAKE_SOURCE_SET: ReadonlySet<string> = new Set(["web", "api", "slack", "automation"]);

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function decodeRepoRef(value: unknown): RepoRef | null {
  const record = asRecord(value);
  if (!record || typeof record.repo !== "string" || !isNullableString(record.branch)) return null;
  return { repo: record.repo, branch: record.branch };
}

function decodeRunUpload(value: unknown): RunUpload | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.name !== "string" ||
    typeof record.content_type !== "string" ||
    typeof record.size_bytes !== "number" ||
    typeof record.created_at !== "string"
  ) {
    return null;
  }
  return {
    id: record.id,
    name: record.name,
    content_type: record.content_type,
    size_bytes: record.size_bytes,
    created_at: record.created_at,
  };
}

/** Decode the OPTIONAL connector on a run row: absent, null, or malformed reads
 *  as "typed in the product" rather than failing the whole row. */
function decodeRunConnector(value: unknown): RunConnector | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.source !== "string" ||
    record.source.length === 0 ||
    !isNullableString(record.sender_name) ||
    !isNullableString(record.sender_avatar_url) ||
    !isNullableString(record.permalink)
  ) {
    return null;
  }
  return {
    source: record.source,
    sender_name: record.sender_name,
    sender_avatar_url: record.sender_avatar_url,
    permalink: record.permalink,
  };
}

function isRunResource(value: unknown): value is RunResource {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.kind !== "string" ||
    typeof record.provider !== "string" ||
    !Array.isArray(record.capabilities) ||
    !record.capabilities.every(
      (item) => typeof item === "string" && RESOURCE_CAPABILITY_SET.has(item),
    ) ||
    !Array.isArray(record.provenance) ||
    !record.provenance.every((item) => {
      const provenance = asRecord(item);
      return (
        provenance !== null &&
        (provenance.source === "explicit" ||
          provenance.source === "user_text" ||
          provenance.source === "legacy_parent") &&
        typeof provenance.channel === "string" &&
        INTAKE_SOURCE_SET.has(provenance.channel) &&
        typeof provenance.raw === "string" &&
        (provenance.start === null || typeof provenance.start === "number") &&
        (provenance.end === null || typeof provenance.end === "number")
      );
    }) ||
    asRecord(record.locator) === null
  ) {
    return false;
  }
  const locator = record.locator as Record<string, unknown>;
  if (record.kind === "code.repository") {
    return (
      record.provider === "github" &&
      locator.type === "github.repository" &&
      typeof locator.repository === "string" &&
      isNullableString(locator.revision)
    );
  }
  if (record.kind === "code.change") {
    return (
      record.provider === "github" &&
      locator.type === "github.pull_request" &&
      typeof locator.repository === "string" &&
      typeof locator.number === "number" &&
      isNullableString(locator.revision)
    );
  }
  if (record.kind === "thread") {
    return record.provider === "useagent" && locator.type === "thread" && typeof locator.id === "string";
  }
  if (record.kind === "file") {
    return locator.type === "file" && typeof locator.id === "string" && isNullableString(locator.name);
  }
  return record.kind === "web.page" && locator.type === "web.page" && typeof locator.url === "string";
}

/** Decode one step at an untrusted HTTP/SSE boundary. Invalid enum values are
 * rejected rather than asserted into the shared contract. */
export function decodeApiStep(value: unknown): ApiStep | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.run_id !== "string" ||
    typeof record.idx !== "number" ||
    typeof record.kind !== "string" ||
    !STEP_KIND_SET.has(record.kind) ||
    typeof record.label !== "string" ||
    !isNullableString(record.chip) ||
    !isNullableString(record.code_json) ||
    typeof record.created_at !== "string"
  ) {
    return null;
  }
  return {
    id: record.id,
    run_id: record.run_id,
    idx: record.idx,
    kind: record.kind as StepKind,
    label: record.label,
    chip: record.chip,
    code_json: record.code_json,
    created_at: record.created_at,
  };
}

function decodeApiRunSummaryBase(value: unknown): ApiRunSummaryBase | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.prompt !== "string" ||
    typeof record.model !== "string" ||
    typeof record.engine !== "string" ||
    !ENGINE_ID_SET.has(record.engine) ||
    typeof record.status !== "string" ||
    !RUN_STATUS_SET.has(record.status) ||
    !isNullableString(record.summary) ||
    !(record.duration_ms === null || typeof record.duration_ms === "number") ||
    !(record.project_id === undefined || isNullableString(record.project_id)) ||
    !isNullableString(record.repo) ||
    !isStringArray(record.repos) ||
    !Array.isArray(record.repo_specs) ||
    typeof record.created_at !== "string" ||
    typeof record.updated_at !== "string"
  ) {
    return null;
  }
  const repoSpecs = record.repo_specs.map(decodeRepoRef);
  if (repoSpecs.some((item) => item === null)) return null;
  return {
    id: record.id,
    prompt: record.prompt,
    model: record.model,
    engine: record.engine as EngineId,
    status: record.status as RunStatus,
    summary: record.summary,
    duration_ms: record.duration_ms,
    project_id: record.project_id ?? null,
    repo: record.repo,
    repos: record.repos,
    repo_specs: repoSpecs as RepoRef[],
    connector: decodeRunConnector(record.connector),
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

const NATIVE_CHILD_SUMMARY_STATUS_SET: ReadonlySet<string> = new Set(
  NATIVE_CHILD_SUMMARY_STATUSES,
);

function decodeNativeChildSummary(value: unknown): ApiNativeChildSummary | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.execution_id !== "string" ||
    typeof record.run_id !== "string" ||
    typeof record.provider !== "string" ||
    typeof record.native_session_id !== "string" ||
    !isNullableString(record.title) ||
    typeof record.status !== "string" ||
    !NATIVE_CHILD_SUMMARY_STATUS_SET.has(record.status) ||
    !isNullableString(record.started_at)
  ) {
    return null;
  }
  return {
    execution_id: record.execution_id,
    run_id: record.run_id,
    provider: record.provider,
    native_session_id: record.native_session_id,
    title: record.title,
    status: record.status as NativeChildSummaryStatus,
    started_at: record.started_at,
  };
}

/** Decode the OPTIONAL native-children projection on a run summary. Returns
 *  `null` on malformed input, `{}` when absent, the decoded fields otherwise. */
function decodeNativeChildrenProjection(
  record: Record<string, unknown>,
): Pick<ApiRunSummary, "native_children" | "native_children_total"> | null {
  if (record.native_children === undefined) {
    return record.native_children_total === undefined ? {} : null;
  }
  if (!Array.isArray(record.native_children)) return null;
  const children = record.native_children.map(decodeNativeChildSummary);
  if (children.some((child) => child === null)) return null;
  const total = record.native_children_total;
  if (
    total !== undefined &&
    (
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < children.length
    )
  ) return null;
  return {
    native_children: children as ApiNativeChildSummary[],
    native_children_total: total ?? children.length,
  };
}

/** Decode the compact run projection used by navigation/dashboard surfaces. */
export function decodeApiRunSummary(value: unknown): ApiRunSummary | null {
  const record = asRecord(value);
  const summary = decodeApiRunSummaryBase(value);
  if (!record || !summary) return null;
  const nativeChildren = decodeNativeChildrenProjection(record);
  if (nativeChildren === null) return null;

  const hasLatestProjection =
    record.latest_run_id !== undefined ||
    record.latest_status !== undefined ||
    record.latest_cancelled !== undefined ||
    record.latest_created_at !== undefined ||
    record.latest_updated_at !== undefined;
  if (!hasLatestProjection) {
    return {
      ...summary,
      ...nativeChildren,
      latest_run_id: summary.id,
      latest_status: summary.status,
      latest_created_at: summary.created_at,
      latest_updated_at: summary.updated_at,
    };
  }

  if (
    typeof record.latest_run_id !== "string" ||
    typeof record.latest_status !== "string" ||
    !RUN_STATUS_SET.has(record.latest_status) ||
    typeof record.latest_created_at !== "string" ||
    typeof record.latest_updated_at !== "string" ||
    !(record.latest_cancelled === undefined || typeof record.latest_cancelled === "boolean")
  ) {
    return null;
  }
  return {
    ...summary,
    ...nativeChildren,
    latest_run_id: record.latest_run_id,
    latest_status: record.latest_status as RunStatus,
    ...(typeof record.latest_cancelled === "boolean"
      ? { latest_cancelled: record.latest_cancelled }
      : {}),
    latest_created_at: record.latest_created_at,
    latest_updated_at: record.latest_updated_at,
  };
}

/** Decode one thread-outline turn skeleton at an untrusted HTTP boundary. */
export function decodeThreadOutlineTurn(value: unknown): ApiThreadOutlineTurn | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.status !== "string" ||
    !RUN_STATUS_SET.has(record.status) ||
    typeof record.step_count !== "number" ||
    typeof record.has_summary !== "boolean" ||
    typeof record.created_at !== "string"
  ) {
    return null;
  }
  return {
    id: record.id,
    status: record.status as RunStatus,
    step_count: record.step_count,
    has_summary: record.has_summary,
    created_at: record.created_at,
  };
}

function decodeRunSetupMetadata(value: unknown): RunSetupMetadata | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const record = asRecord(value);
  if (
    !record ||
    !(record.setup_duration_ms === null || typeof record.setup_duration_ms === "number") ||
    typeof record.snapshot_used !== "boolean"
  ) {
    return undefined;
  }
  return {
    setup_duration_ms: record.setup_duration_ms,
    snapshot_used: record.snapshot_used,
    ...(isNullableString(record.snapshot_id) ? { snapshot_id: record.snapshot_id } : {}),
    ...(isNullableString(record.snapshot_created_at)
      ? { snapshot_created_at: record.snapshot_created_at }
      : {}),
    ...(isNullableString(record.invalidation_reason)
      ? { invalidation_reason: record.invalidation_reason }
      : {}),
    ...(isNullableString(record.restoration_failure)
      ? { restoration_failure: record.restoration_failure }
      : {}),
  };
}

/** Decode a full run row at an untrusted HTTP/SSE boundary. */
export function decodeApiRun(value: unknown): ApiRun | null {
  const record = asRecord(value);
  const summary = decodeApiRunSummaryBase(value);
  if (
    !record ||
    !summary ||
    !isNullableString(record.org_id) ||
    !isNullableString(record.user_id) ||
    !isNullableString(record.parent_run_id) ||
    typeof record.child_session !== "boolean" ||
    typeof record.thread_id !== "string" ||
    !isNullableString(record.engine_session_id) ||
    !Array.isArray(record.resolved_resources) ||
    !record.resolved_resources.every(isRunResource) ||
    typeof record.memory_scope !== "string" ||
    !MEMORY_SCOPE_SET.has(record.memory_scope) ||
    !(record.permission_mode === undefined ||
      (typeof record.permission_mode === "string" && PERMISSION_MODE_SET.has(record.permission_mode))) ||
    !(record.thread_seq === undefined || typeof record.thread_seq === "number") ||
    !isNullableString(record.skill_id) ||
    !(record.skill_version === null || typeof record.skill_version === "number") ||
    !isNullableString(record.skill_content_hash) ||
    !Array.isArray(record.uploads) ||
    !Array.isArray(record.steps)
  ) {
    return null;
  }
  const uploads = record.uploads.map(decodeRunUpload);
  const steps = record.steps.map(decodeApiStep);
  if (uploads.some((item) => item === null) || steps.some((item) => item === null)) return null;
  const setupMetadata = decodeRunSetupMetadata(record.setup_metadata);
  return {
    ...summary,
    org_id: record.org_id,
    user_id: record.user_id,
    parent_run_id: record.parent_run_id,
    child_session: record.child_session,
    thread_id: record.thread_id,
    engine_session_id: record.engine_session_id,
    // Tolerant on purpose: a response from a backend that predates the field
    // must still decode, so absence reads as "no sandbox recorded".
    sandbox_id: isNullableString(record.sandbox_id) ? record.sandbox_id : null,
    ...(isNullableString(record.sandbox_provider) ? { sandbox_provider: record.sandbox_provider } : {}),
    resolved_resources: record.resolved_resources,
    memory_scope: record.memory_scope as MemoryScope,
    // Absent only from a backend that predates the field: the chip then shows nothing.
    ...(typeof record.permission_mode === "string"
      ? { permission_mode: record.permission_mode as PermissionMode }
      : {}),
    // An explicit null (a row from before the choice) stays distinct from an
    // older backend that omits the field; an unknown value reads as omitted.
    ...(record.run_location === null || (typeof record.run_location === "string" && RUN_LOCATION_SET.has(record.run_location))
      ? { run_location: record.run_location as RunLocation | null }
      : {}),
    ...(typeof record.thread_seq === "number" ? { thread_seq: record.thread_seq } : {}),
    ...(setupMetadata !== undefined ? { setup_metadata: setupMetadata } : {}),
    skill_id: record.skill_id,
    skill_version: record.skill_version,
    skill_content_hash: record.skill_content_hash,
    uploads: uploads as RunUpload[],
    steps: steps as ApiStep[],
  };
}

export function decodeApiRunLifecycle(value: unknown): ApiRunLifecycle | null {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.thread_id !== "string" ||
    typeof record.status !== "string" ||
    !RUN_STATUS_SET.has(record.status) ||
    typeof record.cancelled !== "boolean"
  ) return null;
  return {
    id: record.id,
    thread_id: record.thread_id,
    status: record.status as RunStatus,
    cancelled: record.cancelled,
  };
}
