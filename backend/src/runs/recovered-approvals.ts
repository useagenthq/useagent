import type { PermissionMode } from "@useagent/agent-client/wire";
import type { HarnessInterimEvent } from "../engines/types";
import {
  type AutomaticAnswerFence,
  recordedApprovalRequest,
  refuseReadOnlyRequest,
  replyToRuntimeApproval,
  type RuntimeApprovalReplyDependencies,
} from "../engines/runtime-approval";
import { answerSafeOpsRequest, safeOpsApprovalDecision } from "../engines/safe-ops-approval";
import type { ExpectedSandboxBinding } from "../sandboxes/expected-binding";
import { bus, channel, type BusEvent } from "../worker-events";
import { appendStep } from "./repo";

/** The runtime pieces the refusal talks to; a test hands in a fake runtime and keeps the real ledger. */
export type RecoveredApprovalDependencies = Partial<RuntimeApprovalReplyDependencies>;

/** The request id an `approval.resolved` ledger event settles. */
function resolvedRequestId(payload: unknown): string | null {
  const requestId = (payload as { requestId?: unknown } | null | undefined)?.requestId;
  return typeof requestId === "string" ? requestId : null;
}

/** Requests recovery can mark before publishing because the policy decision is local and deterministic. */
export function recoverablePolicyApprovalIds(
  events: readonly HarnessInterimEvent[],
  sessionId: string,
  permissionMode: Extract<PermissionMode, "read-only" | "safe-operations">,
): ReadonlySet<string> {
  if (permissionMode !== "safe-operations") return new Set();
  const resolved = new Set(events
    .filter((event) => event.eventType === "approval.resolved")
    .map((event) => resolvedRequestId(event.payload)));
  return new Set(events.flatMap((event) => {
    if (event.eventType !== "approval.requested") return [];
    const request = recordedApprovalRequest(event.payload, sessionId);
    return request && !resolved.has(request.id) && safeOpsApprovalDecision(request) ? [request.id] : [];
  }));
}

/** Keep policy-owned requests in the durable log while hiding them from pending UI. */
export function markPolicyAnsweredApprovals(
  events: readonly HarnessInterimEvent[],
  policyAnswered: ReadonlySet<string>,
): readonly HarnessInterimEvent[] {
  return events.map((event) => {
    if (event.eventType !== "approval.requested") return event;
    const requestId = (event.payload as { id?: unknown } | null | undefined)?.id;
    if (typeof requestId !== "string" || !policyAnswered.has(requestId) || !event.payload || typeof event.payload !== "object") return event;
    return { ...event, payload: { ...event.payload, answered_by: "safe-operations" } };
  });
}

/** After a restart the live policy observer is gone, so the parked run's
 * re-probe answers each still-open request here through the same reply path.
 * Read-only refusals retain their visible step. Safe operations accepts only
 * policy nonmatches. A failed reply is retried by the next probe. */
export async function answerRecoveredApprovals(
  input: {
    readonly runId: string;
    readonly threadId: string;
    readonly sessionId: string;
    readonly expectedSandbox: ExpectedSandboxBinding | null;
    readonly events: readonly HarnessInterimEvent[];
    readonly permissionMode: Extract<PermissionMode, "read-only" | "safe-operations">;
    readonly signal: AbortSignal;
    /** Existing run-cancel and reconcile-claim checks, evaluated before a reply and
     *  again in the transaction the answer is written from. */
    readonly canAnswer: AutomaticAnswerFence;
  },
  approvals: RecoveredApprovalDependencies = {},
): Promise<ReadonlySet<string>> {
  const resolved = new Set(
    input.events
      .filter((event) => event.eventType === "approval.resolved")
      .map((event) => resolvedRequestId(event.payload)),
  );
  const answered = new Set<string>();
  const policyAnswered = new Set<string>();
  for (const event of input.events) {
    if (event.eventType !== "approval.requested") continue;
    const request = recordedApprovalRequest(event.payload, input.sessionId);
    if (!request || resolved.has(request.id)) continue;
    try {
      if (input.signal.aborted || !(await input.canAnswer())) return policyAnswered;
      if (input.permissionMode === "safe-operations") {
        const allowed = await answerSafeOpsRequest(
          {
            runId: input.runId,
            threadId: input.threadId,
            sessionId: input.sessionId,
            request,
            signal: input.signal,
            expectedSandbox: input.expectedSandbox,
            canReply: input.canAnswer,
          },
          answered,
          (reply) => replyToRuntimeApproval(reply, approvals),
        );
        if (allowed) policyAnswered.add(request.id);
        if (allowed && !allowed.alreadyAnswered) {
          const step = await appendStep(input.runId, {
            kind: allowed.step.kind,
            label: allowed.step.label,
            chip: allowed.step.chip ?? null,
            code: null,
          });
          bus.emit(channel(input.runId), { type: "step", step } satisfies BusEvent);
        }
        continue;
      }
      const refused = await refuseReadOnlyRequest(
        {
          runId: input.runId,
          threadId: input.threadId,
          sessionId: input.sessionId,
          request,
          signal: input.signal,
          expectedSandbox: input.expectedSandbox,
        },
        (reply) => replyToRuntimeApproval(reply, approvals),
      );
      if (refused) policyAnswered.add(request.id);
      if (!refused || refused.alreadyAnswered) continue;
      const step = await appendStep(input.runId, {
        kind: refused.step.kind,
        label: refused.step.label,
        chip: refused.step.chip ?? null,
        code: null,
      });
      bus.emit(channel(input.runId), { type: "step", step } satisfies BusEvent);
    } catch (error) {
      console.error(
        `[reconcile] permission policy answer for ${request.id} on run ${input.runId} failed; the next probe retries:`,
        error,
      );
    }
  }
  return policyAnswered;
}
