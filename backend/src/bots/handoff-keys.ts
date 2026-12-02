import { CANCEL_KEY_PREFIX } from "../commands/cancel";
/**
 * Idempotency-key grammar for bot handoffs. Kept apart from handoffs.ts so the
 * relationship repo can read the grammar back (which parent run followed up
 * into a delegated thread) without importing the dispatch code.
 */

const MENTION_PREFIX = "bot-handoff";
const FOLLOWUP_PREFIX = "bot-handoff-followup";

function reservedIdempotencyKeyPrefixes(): readonly string[] {
  return [`${MENTION_PREFIX}:`, `${FOLLOWUP_PREFIX}:`, CANCEL_KEY_PREFIX];
}

/** The key the @mention path hands a run's message off under: one per (run, bot). */
export function mentionHandoffKey(parentRunId: string, botId: string): string {
  return `${MENTION_PREFIX}:${parentRunId}:${botId}`;
}

/** The command key of a follow-up into the bot's existing delegated thread. */
export function followupHandoffKey(
  parentThreadId: string,
  botId: string,
  callerKey: string,
): string {
  return `${FOLLOWUP_PREFIX}:${parentThreadId}:${botId}:${callerKey}`;
}

/** Prefix match for follow-up command rows (SQL LIKE pattern). */
export const FOLLOWUP_KEY_PATTERN = `${FOLLOWUP_PREFIX}:%`;

/**
 * The parent-thread run whose @mention produced a follow-up command, or null
 * when the follow-up came from elsewhere (the gateway tool uses its own keys).
 * Ids never contain ":" so a plain split is exact.
 */
export function mentionFollowupSourceRunId(key: string): string | null {
  return parseMentionFollowupKey(key)?.sourceRunId ?? null;
}

export interface MentionFollowupKey {
  readonly parentThreadId: string;
  readonly botId: string;
  readonly sourceRunId: string;
}

/** Parse every identity carried by an internal mention-followup command key. */
export function parseMentionFollowupKey(key: string): MentionFollowupKey | null {
  const parts = key.split(":");
  if (parts.length !== 6) return null;
  const [prefix, parentThreadId, botId, mention, runId, mentionBotId] = parts;
  if (prefix !== FOLLOWUP_PREFIX || mention !== MENTION_PREFIX) return null;
  if (!parentThreadId || !runId || !botId || botId !== mentionBotId) return null;
  return { parentThreadId, botId, sourceRunId: runId };
}

/** Browser idempotency keys may not claim the server's bot-handoff namespace. */
/** Keys the plane writes itself (handoffs, stops) are refused at the public run door. */
export function isReservedIdempotencyKey(key: string): boolean {
  return reservedIdempotencyKeyPrefixes().some((prefix) => key.startsWith(prefix));
}

type IdempotencyKeyError =
  | "idempotency_key_required"
  | "invalid_idempotency_key"
  | "idempotency_key_invalid"
  | "reserved_idempotency_key";

interface IdempotencyKeyRequiredRule {
  readonly maxLength?: number;
}

interface InvalidIdempotencyKeyRule {
  readonly maxLength: number;
}

interface ReservedIdempotencyKeyRule {
  readonly optional?: boolean;
}

function reservedPrefixes(): string {
  const prefixes = [...reservedIdempotencyKeyPrefixes()];
  const last = prefixes.pop();
  return prefixes.length > 0 ? `${prefixes.join(", ")} or ${last}` : last ?? "";
}

export function idempotencyKeyRefusal(
  error: "idempotency_key_required",
  rule?: IdempotencyKeyRequiredRule,
): { error: string; message: string };
export function idempotencyKeyRefusal(
  error: "invalid_idempotency_key" | "idempotency_key_invalid",
  rule: InvalidIdempotencyKeyRule,
): { error: string; message: string };
export function idempotencyKeyRefusal(
  error: "reserved_idempotency_key",
  rule?: ReservedIdempotencyKeyRule,
): { error: string; message: string };
export function idempotencyKeyRefusal(
  error: IdempotencyKeyError,
  rule: IdempotencyKeyRequiredRule & ReservedIdempotencyKeyRule = {},
): { error: string; message: string } {
  if (error === "idempotency_key_required") {
    const limit = rule.maxLength === undefined
      ? ""
      : ` It can be up to ${rule.maxLength} characters.`;
    return {
      error,
      message: "Send an Idempotency-Key header with a unique value for this request, such as a UUID, and reuse it only to retry the same request." + limit,
    };
  }
  if (error === "invalid_idempotency_key" || error === "idempotency_key_invalid") {
    return {
      error,
      message: `Send an Idempotency-Key header of 1 to ${rule.maxLength} characters.`,
    };
  }
  return {
    error,
    message: `Idempotency keys that start with ${reservedPrefixes()} are reserved. Use a different key.${rule.optional ? " You can also leave the Idempotency-Key header out." : ""}`,
  };
}
