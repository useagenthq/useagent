import type { PermissionMode } from "@useagent/agent-client/wire";
import type { HarnessInterimEvent } from "../engines/types";
import {
  recordedApprovalRequest,
  refuseReadOnlyRequest,
  replyToRuntimeApproval,
  type RuntimeApprovalReplyDependencies,
} from "../engines/runtime-approval";
import { answerSafeOpsRequest } from "../engines/safe-ops-approval";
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
  },
  approvals: RecoveredApprovalDependencies = {},
): Promise<void> {
  const resolved = new Set(
    input.events
      .filter((event) => event.eventType === "approval.resolved")
      .map((event) => resolvedRequestId(event.payload)),
  );
  const answered = new Set<string>();
  for (const event of input.events) {
    if (event.eventType !== "approval.requested") continue;
    const request = recordedApprovalRequest(event.payload, input.sessionId);
    if (!request || resolved.has(request.id)) continue;
    try {
      if (input.permissionMode === "safe-operations") {
        const allowed = await answerSafeOpsRequest(
          {
            runId: input.runId,
            threadId: input.threadId,
            sessionId: input.sessionId,
            request,
            signal: new AbortController().signal,
            expectedSandbox: input.expectedSandbox,
          },
          answered,
          (reply) => replyToRuntimeApproval(reply, approvals),
        );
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
          signal: new AbortController().signal,
          expectedSandbox: input.expectedSandbox,
        },
        (reply) => replyToRuntimeApproval(reply, approvals),
      );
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
}
