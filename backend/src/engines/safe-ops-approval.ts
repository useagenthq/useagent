import type { ExpectedSandboxBinding } from "../sandboxes/expected-binding";
import { matchSafeOps } from "./safe-ops";
import { trimShellBlanks } from "./safe-ops-scanner";
import { commandIsFullyUnderstood } from "./safe-ops-understanding";
import {
  type AutomaticAnswerFence,
  RuntimeApprovalError,
  type RuntimeApprovalReply,
  type RuntimeApprovalRequest,
} from "./runtime-approval";
import { RUNTIME_DETAIL_LIMIT } from "./runtime-v2-view";
import type { EmitStep } from "./types";

const LABELLED_DETAIL = /^(?:Bash|Run command):\s(.*)$/s;

function isCutDetail(detail: string): boolean {
  return detail.trimEnd().endsWith("…") || detail.length >= RUNTIME_DETAIL_LIMIT - 1;
}

function commandIsPlainAndOutsidePolicy(detail: string): boolean {
  const trimmed = trimShellBlanks(detail);
  if (!trimmed || isCutDetail(detail) || trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  const labelled = LABELLED_DETAIL.exec(trimmed);
  const candidates = labelled ? [trimShellBlanks(labelled[1]!)] : [trimmed];
  if (candidates.some((candidate) => !candidate || candidate.startsWith("{") || candidate.startsWith("["))) {
    return false;
  }
  return candidates.every((candidate) => matchSafeOps(candidate) === null && commandIsFullyUnderstood(candidate));
}

/** The automatic answer for one request in Safe operations mode. Commands
 * without usable text fail closed so a member can decide them. */
export function safeOpsApprovalDecision(
  request: Pick<RuntimeApprovalRequest, "requestKind" | "detail">,
): "accept" | null {
  if (request.requestKind === "file-read") return "accept";
  if (request.requestKind !== "command") return null;
  if (typeof request.detail !== "string" || !request.detail.trim() || isCutDetail(request.detail)) return null;
  return commandIsPlainAndOutsidePolicy(request.detail) ? "accept" : null;
}

/** Answer one Safe operations request through the native reply path. The
 * caller-owned set prevents repeated snapshots from answering the same request
 * twice; the reply path's durable receipt provides the restart boundary, and it
 * decides again on the runtime's own copy of the request before it answers. */
export async function answerSafeOpsRequest(
  input: {
    readonly runId: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly request: RuntimeApprovalRequest;
    readonly signal: AbortSignal;
    readonly expectedSandbox: ExpectedSandboxBinding | null;
    /** Lifecycle ownership: checked before the reply starts and again by the
     *  reply in the transaction it writes the answer from. */
    readonly canReply: AutomaticAnswerFence;
  },
  answeredRequests: Set<string>,
  reply: RuntimeApprovalReply,
): Promise<{ alreadyAnswered: boolean; step: EmitStep } | null> {
  if (answeredRequests.has(input.request.id)) return null;
  const decision = safeOpsApprovalDecision(input.request);
  if (!decision) return null;
  input.signal.throwIfAborted();
  if (!(await input.canReply())) return null;
  input.signal.throwIfAborted();
  let result: { alreadyAnswered: boolean };
  try {
    result = await reply({
      runId: input.runId,
      threadId: input.threadId,
      sessionId: input.sessionId,
      requestId: input.request.id,
      decision,
      signal: input.signal,
      expectedSandbox: input.expectedSandbox,
      permissionMode: "safe-operations",
      canReply: input.canReply,
      qualifies: (runtimeCopy) => safeOpsApprovalDecision(runtimeCopy) === decision,
    });
  } catch (error) {
    if (error instanceof RuntimeApprovalError && error.code === "approval_reply_fenced") return null;
    throw error;
  }
  answeredRequests.add(input.request.id);
  const action = input.request.requestKind === "file-read" ? "read a file" : "run a command";
  return {
    ...result,
    step: { kind: "task", label: `Allowed by Safe operations: ${action}`, chip: "safe-operations" },
  };
}
