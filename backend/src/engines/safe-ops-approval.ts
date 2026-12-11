import type { ExpectedSandboxBinding } from "../sandboxes/expected-binding";
import { matchSafeOps } from "./safe-ops";
import { commandIsFullyUnderstood } from "./safe-ops-understanding";
import type { RuntimeApprovalReply, RuntimeApprovalRequest } from "./runtime-approval";
import { RUNTIME_DETAIL_LIMIT } from "./runtime-v2-view";
import type { EmitStep } from "./types";

const LABELLED_DETAIL = /^[A-Za-z_][A-Za-z0-9_-]*(?: [A-Za-z_][A-Za-z0-9_-]*){0,2}:\s(.*)$/s;

function isCutDetail(detail: string): boolean {
  return detail.trimEnd().endsWith("…") || detail.length >= RUNTIME_DETAIL_LIMIT - 1;
}

function commandIsPlainAndOutsidePolicy(detail: string): boolean {
  const trimmed = detail.trim();
  if (!trimmed || isCutDetail(detail) || trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  const labelled = LABELLED_DETAIL.exec(trimmed);
  const candidates = labelled ? [trimmed, labelled[1]!.trim()] : [trimmed];
  if (candidates.some((candidate) => !candidate || candidate.startsWith("{") || candidate.startsWith("["))) {
    return false;
  }
  return candidates.every((candidate) => commandIsFullyUnderstood(candidate) && matchSafeOps(candidate) === null);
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
 * twice; the reply path's durable receipt provides the restart boundary. */
export async function answerSafeOpsRequest(
  input: {
    readonly runId: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly request: RuntimeApprovalRequest;
    readonly signal: AbortSignal;
    readonly expectedSandbox: ExpectedSandboxBinding | null;
    /** Re-check lifecycle ownership immediately before the runtime reply. */
    readonly canReply?: () => boolean | Promise<boolean>;
  },
  answeredRequests: Set<string>,
  reply: RuntimeApprovalReply,
): Promise<{ alreadyAnswered: boolean; step: EmitStep } | null> {
  if (answeredRequests.has(input.request.id)) return null;
  const decision = safeOpsApprovalDecision(input.request);
  if (!decision) return null;
  input.signal.throwIfAborted();
  if (input.canReply && !(await input.canReply())) return null;
  input.signal.throwIfAborted();
  const result = await reply({
    runId: input.runId,
    threadId: input.threadId,
    sessionId: input.sessionId,
    requestId: input.request.id,
    decision,
    signal: input.signal,
    expectedSandbox: input.expectedSandbox,
    permissionMode: "safe-operations",
  });
  answeredRequests.add(input.request.id);
  const action = input.request.requestKind === "file-read" ? "read a file" : "run a command";
  return {
    ...result,
    step: { kind: "task", label: `Allowed by Safe operations: ${action}`, chip: "safe-operations" },
  };
}
