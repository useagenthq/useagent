import { describe, expect, test } from "bun:test";
import { RunAdmissionClosedError } from "../src/commands/admission";
import { RunPromptTooLargeError } from "../src/commands/prompt-policy";
import { FleetQueueLimitError } from "../src/fleet/intake";
import { NotAMemberError } from "../src/provider-connections/repo";
import { SandboxMinutesExceededError } from "../src/runs/sandbox-minutes";
import { SpendAllowanceExceededError } from "../src/runs/spend";
import { runStartRefusalResponse } from "../src/runs/start-refusal";
import { UploadClaimError } from "../src/uploads/repo";

describe("run start refusal response", () => {
  test("maps a full fleet queue", () => {
    expect(runStartRefusalResponse(new FleetQueueLimitError("org-1", 7))).toEqual({
      status: 429,
      body: { error: "fleet_queue_full", retryable: true, limit: 7 },
    });
  });

  test("maps closed admission", () => {
    const error = new RunAdmissionClosedError({
      open: false,
      operationId: "deploy-1",
      actor: "test",
      reason: "deploying",
      changedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(runStartRefusalResponse(error)).toEqual({
      status: 503,
      body: {
        error: "run_admission_closed",
        retryable: true,
        message: "A release is being installed. Send your task again in a moment.",
      },
    });
  });

  test("maps someone who is no longer in the workspace", () => {
    expect(runStartRefusalResponse(new NotAMemberError())).toEqual({
      status: 403,
      body: { error: "not_a_member", message: "You are no longer a member of this workspace." },
    });
  });

  test("maps the spend cap", () => {
    expect(runStartRefusalResponse(new SpendAllowanceExceededError(50, 50))).toEqual({
      status: 402,
      body: {
        error: "spend_allowance_exceeded",
        message: "You have spent $50.00 of your $50.00 allowance. New tasks are paused until it is raised.",
        spent: 50,
        allowance: 50,
      },
    });
  });

  test("maps the sandbox minutes cap", () => {
    expect(runStartRefusalResponse(new SandboxMinutesExceededError(600, 600))).toEqual({
      status: 402,
      body: {
        error: "sandbox_minutes_exceeded",
        message: "You have used 600 of your 600 sandbox minutes. New tasks are paused until the cap is raised.",
        used: 600,
        cap: 600,
      },
    });
  });

  test("maps an oversized prompt", () => {
    expect(runStartRefusalResponse(new RunPromptTooLargeError())).toEqual({
      status: 413,
      body: { error: "prompt_too_large" },
    });
  });

  test("maps unavailable uploads", () => {
    expect(runStartRefusalResponse(new UploadClaimError())).toEqual({
      status: 409,
      body: { error: "upload_unavailable" },
    });
  });

  test("returns null for an unknown error", () => {
    expect(runStartRefusalResponse(new Error("unknown"))).toBeNull();
  });
});
