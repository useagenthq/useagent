import { RunAdmissionClosedError } from "../commands/admission";
import { RunPromptTooLargeError } from "../commands/prompt-policy";
import { FleetQueueLimitError } from "../fleet/intake";
import { NotAMemberError } from "../provider-connections/repo";
import { UploadClaimError } from "../uploads/repo";
import { SandboxMinutesExceededError } from "./sandbox-minutes";
import { SpendAllowanceExceededError } from "./spend";

export interface RunStartRefusalResponse {
  readonly status: 402 | 403 | 409 | 413 | 429 | 503;
  readonly body: Record<string, unknown>;
}

/** The HTTP answer shared by every route that starts a run. */
export function runStartRefusalResponse(error: unknown): RunStartRefusalResponse | null {
  if (error instanceof FleetQueueLimitError) {
    return {
      status: 429,
      body: { error: error.code, retryable: true, limit: error.limit },
    };
  }
  if (error instanceof RunAdmissionClosedError) {
    return { status: 503, body: error.body };
  }
  if (error instanceof NotAMemberError) {
    return { status: 403, body: error.body };
  }
  if (error instanceof SpendAllowanceExceededError) {
    return { status: 402, body: error.body };
  }
  if (error instanceof SandboxMinutesExceededError) {
    return { status: 402, body: error.body };
  }
  if (error instanceof RunPromptTooLargeError) {
    return { status: 413, body: { error: error.code } };
  }
  if (error instanceof UploadClaimError) {
    return { status: 409, body: { error: error.code } };
  }
  return null;
}
