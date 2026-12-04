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

export type TurnFailureKind = "transient" | "provider";

export interface TurnFailureClassification {
  readonly kind: TurnFailureKind;
  /** True when the run can be safely re-dispatched on its thread. */
  readonly resumable: boolean;
  /** The terminal step's label. */
  readonly label: string;
  /** User-visible failure summary (no em dashes; truncated for storage). */
  readonly summary: string;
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

function sandboxFailureChain(error: unknown): { chain: unknown[]; index: number } | null {
  const chain = causeChain(error);
  const index = chain.findIndex(isSandboxUnresponsiveError);
  return index === -1 ? null : { chain, index };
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
): TurnFailureClassification {
  if (sandboxFailureChain(error)) {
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
  return {
    kind: "provider",
    resumable: false,
    label: "Engine error",
    summary: message
      ? `error: ${message.replace(/\s+/g, " ").slice(0, 180)}`
      : "engine error",
  };
}
