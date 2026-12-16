import { describe, expect, test } from "bun:test";
import {
  approvalDecisionAllowed,
  configuredRuntimeMode,
  isPermissionMode,
  narrowerPermissionMode,
  PermissionModeUnsupportedError,
  permissionModeSupported,
  readOnlyRefusal,
  runtimeModeFor,
} from "./permission-mode";
import { buildRuntimeThreadCreateCommand, buildRuntimeTurnStartCommand } from "./runtime-orchestration";

describe("permission modes", () => {
  test("the runtime is steered with the run's own mode; control-plane policies ride approval-required", () => {
    expect(runtimeModeFor("full-access")).toBe("full-access");
    expect(runtimeModeFor("approval-required")).toBe("approval-required");
    expect(runtimeModeFor("auto-accept-edits")).toBe("auto-accept-edits");
    expect(runtimeModeFor("auto")).toBe("auto");
    expect(runtimeModeFor("read-only")).toBe("approval-required");
    expect(runtimeModeFor("safe-operations")).toBe("approval-required");
    // Full access reaches the runtime's thread as full access: nothing waits. The
    // turn's own message carries no mode; the runtime runs the thread's.
    const ctx = { runId: "run-1", threadId: "thread-1", model: undefined };
    expect(buildRuntimeThreadCreateCommand(ctx, "codex", runtimeModeFor("full-access")).runtimeMode).toBe("full-access");
    expect(buildRuntimeTurnStartCommand(ctx, "codex", "hello")).not.toHaveProperty("runtimeMode");
  });

  test("a read-only run refuses commands, file changes and unknown requests, and lets reads through", () => {
    expect(readOnlyRefusal({ requestKind: "file-read" })).toBeNull();
    expect(readOnlyRefusal({ requestKind: "command" })).toBe("run a command");
    expect(readOnlyRefusal({ requestKind: "file-change" })).toBe("change files");
    expect(readOnlyRefusal({ requestKind: "other" })).toBe("use a tool");
  });

  test("read only refuses writes and Safe operations refuses session grants", () => {
    expect(approvalDecisionAllowed("read-only", { requestKind: "file-change" }, "accept")).toBe(false);
    expect(approvalDecisionAllowed("read-only", { requestKind: "command" }, "acceptForSession")).toBe(false);
    expect(approvalDecisionAllowed("read-only", { requestKind: "command" }, "decline")).toBe(true);
    expect(approvalDecisionAllowed("read-only", { requestKind: "command" }, "cancel")).toBe(true);
    expect(approvalDecisionAllowed("read-only", { requestKind: "file-read" }, "accept")).toBe(true);
    expect(approvalDecisionAllowed("safe-operations", { requestKind: "command" }, "accept")).toBe(true);
    expect(approvalDecisionAllowed("safe-operations", { requestKind: "command" }, "acceptForSession")).toBe(false);
    expect(approvalDecisionAllowed("safe-operations", { requestKind: "file-read" }, "acceptForSession")).toBe(false);
    expect(approvalDecisionAllowed("approval-required", { requestKind: "file-change" }, "accept")).toBe(true);
    expect(approvalDecisionAllowed("full-access", { requestKind: "command" }, "acceptForSession")).toBe(true);
  });

  test("only Pi cannot honour a mode below full access", () => {
    expect(permissionModeSupported("pi")).toBe(false);
    for (const engine of ["codex", "claude", "claude-sdk", "opencode", "daytona", "mock"]) {
      expect(permissionModeSupported(engine)).toBe(true);
    }
  });

  test("validates the wire enum and keeps the operator posture as the default", () => {
    expect(isPermissionMode("read-only")).toBe(true);
    expect(isPermissionMode("safe-operations")).toBe(true);
    expect(isPermissionMode("yolo")).toBe(false);
    expect(isPermissionMode(null)).toBe(false);
    expect(configuredRuntimeMode({})).toBe("full-access");
    expect(configuredRuntimeMode({ RUNTIME_MODE: "approval-required" })).toBe("approval-required");
  });

  test("a handed-off turn takes the narrower of the two modes, and an unsupported pairing names itself", () => {
    expect(narrowerPermissionMode("full-access", "read-only")).toBe("read-only");
    expect(narrowerPermissionMode("approval-required", "auto-accept-edits")).toBe("approval-required");
    expect(narrowerPermissionMode("auto", "full-access")).toBe("auto");
    expect(narrowerPermissionMode("full-access", "full-access")).toBe("full-access");
    expect(narrowerPermissionMode("safe-operations", "read-only")).toBe("read-only");
    expect(narrowerPermissionMode("safe-operations", "approval-required")).toBe("approval-required");
    expect(narrowerPermissionMode("safe-operations", "auto-accept-edits")).toBe("approval-required");
    expect(narrowerPermissionMode("safe-operations", "auto")).toBe("safe-operations");
    expect(narrowerPermissionMode("safe-operations", "full-access")).toBe("safe-operations");
    expect(narrowerPermissionMode("read-only", "safe-operations")).toBe("read-only");
    expect(narrowerPermissionMode("approval-required", "safe-operations")).toBe("approval-required");
    expect(narrowerPermissionMode("auto-accept-edits", "safe-operations")).toBe("approval-required");
    expect(narrowerPermissionMode("auto", "safe-operations")).toBe("safe-operations");
    expect(narrowerPermissionMode("full-access", "safe-operations")).toBe("safe-operations");
    const error = new PermissionModeUnsupportedError("pi", "read-only");
    expect(error.code).toBe("permission_mode_unsupported");
    expect(error.message).toContain("pi");
    const safeOperationsError = new PermissionModeUnsupportedError("pi", "safe-operations");
    expect(safeOperationsError.code).toBe("permission_mode_unsupported");
    expect(safeOperationsError.message).toContain("safe-operations");
  });
});
