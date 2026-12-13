// ---------------------------------------------------------------------------
// Honest turn-failure classification.
//
// A deploy that restarts the backend UNDER a live run drops the provider
// stream mid-turn (the sandbox-side WebSocket to the in-process relay closes,
// surfacing as "The provider stream closed before the turn settled"). That is a
// TRANSIENT infrastructure interruption, not a provider error: the model did
// nothing wrong and the turn is safe to resume. Reporting it as a bare "engine
// error" strands the user with an unactionable failure.
//
// This module distinguishes a transient stream drop (backend restarted / stream
// dropped) from a real provider/engine error, and composes a resumable failure
// summary that says so. It is PURE + deterministic so the classification is
// unit-tested in isolation.
//
// FOLLOW-UP (relay reconnect): the codex subscription relay capability is
// single-use by design (issued per turn, `consumed` on accept, deleted on
// open in src/provider-connections/codex-subscription-relay.ts), so a true
// mid-turn reconnect needs a RE-ISSUED capability bound to the same
// org/user/thread/run. That is deferred; this change implements the honest
// classification + resumable-summary half so an interrupted turn is at least
// reported truthfully and can be re-dispatched on the thread.
// ---------------------------------------------------------------------------

import { providerKeyLimitReason } from "../provider-gateway/key-limit";
import { relayedKeyRejectedFailure } from "../provider-gateway/rejected-key";
import { isSandboxUnresponsiveError } from "@useagent/sandbox-contract";
import { errorMessage } from "../util/error-message";

/** Substrings that mark a dropped provider stream (transient infrastructure
 *  interruption, e.g. the backend restarting under a live turn) rather than a
 *  real provider/engine error. Sourced from the runtime thread stream
 *  (src/engines/runtime-event-stream.ts), which raises these when the sandbox's
 *  WebSocket to the relay closes before the turn settled. */
const TRANSIENT_STREAM_MARKERS = [
  "The provider stream closed before the turn settled",
  "The provider stream connection failed",
  "The provider thread subscription failed",
] as const;

export type TurnFailureKind = "transient" | "usage_limit" | "provider";

export interface TurnFailureClassification {
  readonly kind: TurnFailureKind;
  /** True when the run can be safely re-dispatched on its thread. */
  readonly resumable: boolean;
  /** The terminal step's label. */
  readonly label: string;
  /** User-visible failure summary (no em dashes; truncated for storage). */
  readonly summary: string;
  /** ISO-8601 reset timestamp when `kind === "usage_limit"` and the provider reported one. */
  readonly resetAt?: string | null;
}

const MAX_CAUSE_DEPTH = 5;

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (chain.length < MAX_CAUSE_DEPTH) {
    if (typeof current === "object" && current !== null && seen.has(current)) break;
    chain.push(current);
    if (typeof current !== "object" || current === null) break;
    seen.add(current);
    let cause: unknown;
    try {
      if (!("cause" in current)) break;
      cause = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
    if (cause === undefined) break;
    current = cause;
  }
  return chain;
}

function failureText(error: unknown): string {
  return errorMessage(error ?? "");
}

function sandboxFailureChainFrom(chain: unknown[]): { chain: unknown[]; index: number } | null {
  const index = chain.findIndex(isSandboxUnresponsiveError);
  return index === -1 ? null : { chain, index };
}

function sandboxFailureChain(error: unknown): { chain: unknown[]; index: number } | null {
  return sandboxFailureChainFrom(causeChain(error));
}

/** Preserve an unresponsive operation's original SDK or RPC text in operator logs. */
export function turnFailureLogMessage(error: unknown): string {
  const failure = sandboxFailureChain(error);
  if (!failure) return errorMessage(error);
  const message = errorMessage(failure.chain[failure.index]);
  const detail = errorMessage(failure.chain.at(-1));
  return failure.index === failure.chain.length - 1 || !detail
    ? message
    : `${message}: ${detail}`;
}

/** Whether OpenRouter's words say no host of the model was left and the
 *  account's own zero data retention left out each one ("0 endpoints out of N
 *  requested ... ZDR violation (account settings): N endpoints excluded"). A
 *  request that asked for zero retention itself says "(request)". */
function zeroRetentionLeftOutEveryHost(text: string): boolean {
  const requested = /\b0 endpoints? out of (\d+) requested\b/i.exec(text)?.[1];
  const excluded = /\bZDR violation \(account settings\):\s*(\d+) endpoints? excluded\b/i.exec(text)?.[1];
  return requested !== undefined && requested === excluded;
}

const AUTH_ERROR_CODES = new Set([
  "authentication_error",
  "invalid_api_key",
  "unauthorized",
  "invalid_authentication",
  "permission_error",
]);

const USAGE_LIMIT_CODES = new Set([
  "rate_limit_exceeded",
  "rate_limit_error",
  "ratelimiterror",
  "insufficient_quota",
  "usage_limit",
  "usage_limit_reached",
  "usage_limit_exceeded",
  "quota_exceeded",
  "tokens_limit_exceeded",
  "requests_limit_exceeded",
  "resource_exhausted",
]);

const USAGE_LIMIT_TEXT_PATTERNS = [
  /\b(?:hit|reached|exceeded)\s+(?:your|the|its)?\s*(?:[\w-]+\s+)?(?:usage|rate|token|request|message|spending|credit)\s+limit\b/i,
  /\busage\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\brate\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bexceeded\s+your\s+current\s+quota\b/i,
  /\b(?:rate_limit_exceeded|rate_limit_error|insufficient_quota|usage_limit_reached|usage_limit_exceeded|resource_exhausted)\b/i,
] as const;

const HTTP_429_PATTERN =
  /(?:\b(?:http|status|apierror|upstream|error)\b[^\n]{0,20}\b429\b|\b429\s+too\s+many\s+requests\b|status_code[=:]\s*429\b)/i;

const HTTP_401_AUTH_PATTERN =
  /\b401\b[^\n]{0,80}\b(?:invalid|unauthorized|authentication|api[_ ]?key|token)\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecordString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readRecordNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Extract JSON object payloads embedded in an error string (e.g. `APIError: 429 {...}`). */
function embeddedJsonObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let start = text.indexOf("{");
  while (start !== -1 && found.length < 4) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inString = false;
      } else if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (isRecord(parsed)) found.push(parsed);
    } catch {
      // Ignore malformed JSON slices.
    }
    start = text.indexOf("{", end + 1);
  }
  return found;
}

/** Flatten structured objects from the error cause chain and embedded JSON payloads. */
function structuredObjects(chain: readonly unknown[], text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  const pushWithNested = (obj: Record<string, unknown>) => {
    objects.push(obj);
    for (const key of ["error", "data", "body", "response", "metadata"]) {
      const nested = obj[key];
      if (isRecord(nested)) objects.push(nested);
    }
  };
  for (const item of chain) {
    if (isRecord(item)) pushWithNested(item);
  }
  for (const parsed of embeddedJsonObjects(text)) {
    pushWithNested(parsed);
  }
  return objects;
}

function readHeaderValue(headers: unknown, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const val = headers.get(target);
    return val?.trim() || null;
  }
  if (isRecord(headers)) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== target) continue;
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return null;
}

const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

function toValidIso(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS || ms > MAX_VALID_EPOCH_MS) return null;
  return new Date(ms).toISOString();
}

function parseEpochOrTimestamp(raw: unknown): string | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 1_000_000_000_000) return toValidIso(raw);
    if (raw >= 1_000_000_000) return toValidIso(raw * 1000);
    return null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return num >= 1_000_000_000_000 ? toValidIso(num) : toValidIso(num * 1000);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? toValidIso(parsed) : null;
}

/** Parse compact duration strings like "2m30s", "1h5m", "45s", "500ms", or "15 minutes". */
function parseDurationMs(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let totalMs = 0;
  let matched = false;
  const tokenPattern = /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/g;
  for (const match of trimmed.matchAll(tokenPattern)) {
    const amount = Number(match[1]);
    const unit = match[2];
    if (!unit || !Number.isFinite(amount) || amount < 0) continue;
    matched = true;
    if (unit === "ms" || unit.startsWith("millisecond")) totalMs += amount;
    else if (unit.startsWith("h")) totalMs += amount * 3_600_000;
    else if (unit.startsWith("m")) totalMs += amount * 60_000;
    else if (unit.startsWith("s")) totalMs += amount * 1_000;
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : null;
}

function parseRetryAfterValue(raw: unknown, nowMs: number, unit: "seconds" | "ms" = "seconds"): string | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return toValidIso(nowMs + (unit === "ms" ? raw : raw * 1000));
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (num > 0) return toValidIso(nowMs + (unit === "ms" ? num : num * 1000));
    return null;
  }
  const durationMs = parseDurationMs(trimmed);
  if (durationMs !== null) return toValidIso(nowMs + durationMs);
  return parseEpochOrTimestamp(trimmed);
}

const TIMESTAMP_RESET_KEYS = [
  "usage_limit_reset_at",
  "resets_at",
  "resetsAt",
  "reset_at",
  "resetAt",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-reset",
  "x-ratelimit-reset",
  "x-ratelimit-reset-time",
] as const;

const RELATIVE_MS_KEYS = ["retry_after_ms", "retryAfterMs", "retry-after-ms"] as const;

const RELATIVE_RETRY_KEYS = [
  "retry-after",
  "retry_after",
  "retryAfter",
  "x-ratelimit-reset-requests",
  "x-ratelimit-reset-tokens",
] as const;

/** Extract an ISO-8601 reset timestamp from a usage/rate-limit error when the
 *  provider reported one (ISO timestamp, Unix epoch, Retry-After seconds/date,
 *  or reset duration). Returns null when unavailable or invalid. */
export function extractUsageLimitResetAt(
  error: unknown,
  text: string = failureText(error),
  nowMs: number = Date.now(),
  chain: readonly unknown[] = causeChain(error),
): string | null {
  const objects = structuredObjects(chain, text);
  for (const obj of objects) {
    for (const key of TIMESTAMP_RESET_KEYS) {
      const iso = parseEpochOrTimestamp(obj[key]);
      if (iso) return iso;
    }
    const headers = obj.headers;
    if (headers) {
      for (const key of TIMESTAMP_RESET_KEYS) {
        const val = readHeaderValue(headers, key);
        const iso = val ? parseEpochOrTimestamp(val) : null;
        if (iso) return iso;
      }
      for (const key of RELATIVE_MS_KEYS) {
        const val = readHeaderValue(headers, key);
        const iso = val ? parseRetryAfterValue(val, nowMs, "ms") : null;
        if (iso) return iso;
      }
      for (const key of RELATIVE_RETRY_KEYS) {
        const val = readHeaderValue(headers, key);
        const iso = val ? parseRetryAfterValue(val, nowMs, "seconds") : null;
        if (iso) return iso;
      }
    }
    for (const key of RELATIVE_MS_KEYS) {
      const iso = parseRetryAfterValue(obj[key], nowMs, "ms");
      if (iso) return iso;
    }
    for (const key of RELATIVE_RETRY_KEYS) {
      const iso = parseRetryAfterValue(obj[key], nowMs, "seconds");
      if (iso) return iso;
    }
  }

  // Natural timestamp or duration in provider prose (e.g. "resets at 2026-12-08T08:00:00Z"
  // or "try again in 15 minutes").
  const isoMatch =
    /(?:resets?\s+(?:at|on)?|try\s+again\s+(?:at|after)|retry\s+after)\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(
      text,
    );
  if (isoMatch?.[1]) {
    const iso = parseEpochOrTimestamp(isoMatch[1]);
    if (iso) return iso;
  }
  const durationMatch =
    /(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in)|wait)\s+(?:about\s+)?(\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*(?:and\s+)?\d+(?:\.\d+)?\s*(?:minutes?|mins?|m|seconds?|secs?|s))?)/i.exec(
      text,
    );
  if (durationMatch?.[1]) {
    const durationMs = parseDurationMs(durationMatch[1]);
    if (durationMs !== null) return toValidIso(nowMs + durationMs);
  }
  return null;
}

/** True when the error is a provider usage or rate limit (NOT an auth failure
 *  and NOT a general execution failure). Prefers structured status/codes over
 *  prose. */
export function isUsageLimitError(
  error: unknown,
  text: string = failureText(error),
  chain: readonly unknown[] = causeChain(error),
): boolean {
  const objects = structuredObjects(chain, text);
  let sawStatus429 = false;
  let sawUsageCode = false;
  let sawAuthFailure = false;

  for (const obj of objects) {
    const status = readRecordNumber(obj, "status") ?? readRecordNumber(obj, "statusCode");
    if (status === 429) sawStatus429 = true;
    if (status === 401) sawAuthFailure = true;

    const codeNum = readRecordNumber(obj, "code");
    if (codeNum === 429) sawStatus429 = true;
    if (codeNum === 401) sawAuthFailure = true;

    for (const key of ["code", "type", "error_code", "name"]) {
      const value = readRecordString(obj, key)?.toLowerCase();
      if (!value) continue;
      if (USAGE_LIMIT_CODES.has(value)) sawUsageCode = true;
      if (AUTH_ERROR_CODES.has(value)) sawAuthFailure = true;
    }
  }

  if (sawAuthFailure && !sawStatus429 && !sawUsageCode) return false;
  if (sawStatus429 || sawUsageCode) return true;
  if (HTTP_401_AUTH_PATTERN.test(text) && !HTTP_429_PATTERN.test(text)) return false;
  if (HTTP_429_PATTERN.test(text)) return true;
  return USAGE_LIMIT_TEXT_PATTERNS.some((pattern) => pattern.test(text));
}

/** True when the error is a dropped provider stream (transient), NOT a real
 *  provider error. Cancellation + timeout are resolved BEFORE this by the
 *  worker; this only classifies the remaining engine errors. */
export function isTransientStreamDrop(error: unknown): boolean {
  const message = failureText(error);
  return TRANSIENT_STREAM_MARKERS.some((marker) => message.includes(marker));
}

/** Classify a non-cancelled, non-timed-out engine turn error into a transient
 *  stream drop (resumable) or a real provider error, and compose its resumable
 *  failure summary. The provider-error branch mirrors the worker's existing
 *  `error: <message>` shape so no honest failure loses its detail. */
export function classifyTurnFailure(
  error: unknown,
  redactText: (text: string) => string = (text) => text,
  nowMs: number = Date.now(),
): TurnFailureClassification {
  const chain = causeChain(error);
  if (sandboxFailureChainFrom(chain)) {
    return {
      kind: "transient",
      resumable: true,
      label: "Computer stopped responding",
      summary: "This task's computer stopped responding. Send your message again.",
    };
  }
  if (isTransientStreamDrop(error)) {
    return {
      kind: "transient",
      resumable: true,
      label: "Interrupted (resumable)",
      summary:
        "interrupted: the backend restarted or the provider stream dropped " +
        "before the turn settled. This is transient, not a provider error - " +
        "resend the message to resume.",
    };
  }
  // A spent provider key is the one provider error worth naming plainly: the
  // engine relays the provider's refusal text, and the fix is an admin's.
  const keyLimit = providerKeyLimitReason(failureText(error));
  if (keyLimit) {
    return { kind: "provider", resumable: false, label: "Provider key limit reached", summary: keyLimit };
  }
  // A member's key the provider rejected: the gateway marked it and handed the
  // engine this remedy, which the engine relays in its error.
  const rejected = relayedKeyRejectedFailure(failureText(error));
  if (rejected) {
    return { kind: "provider", resumable: false, label: rejected.label, summary: rejected.reason };
  }
  // Every host of the model left out by the zero data retention the OpenRouter
  // account behind the key enforces (404 "0 endpoints out of 1 requested ...
  // ZDR violation (account settings): 1 endpoint excluded"); a host the request
  // itself ruled out is not that setting. The text does not say whose account it
  // is. Read after redaction: a secret that happens to quote these words is not one.
  const message = redactText(failureText(error));
  if (zeroRetentionLeftOutEveryHost(message)) {
    return {
      kind: "provider",
      resumable: false,
      label: "Model blocked by privacy settings",
      summary: "This model can't run under the privacy settings of the OpenRouter account this task uses: " +
        "every service that hosts it may keep a copy of what you send. Pick another model.",
    };
  }
  if (isUsageLimitError(error, message, chain)) {
    const resetAt = extractUsageLimitResetAt(error, message, nowMs, chain);
    return {
      kind: "usage_limit",
      resumable: true,
      label: "Usage limit reached",
      summary: "Usage limit reached for this provider. Continue on another engine or wait until the limit resets.",
      resetAt,
    };
  }
  return {
    kind: "provider",
    resumable: false,
    label: "Engine error",
    summary: message
      ? `error: ${message.replace(/\s+/g, " ").slice(0, 180)}`
      : "engine error",
  };
}
