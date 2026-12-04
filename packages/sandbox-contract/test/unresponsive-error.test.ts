import { describe, expect, test } from "bun:test";
import {
  SANDBOX_STOPPED_RESPONDING_MESSAGE,
  SandboxUnresponsiveError,
  isSandboxUnresponsiveError,
} from "../src/index";

describe("SandboxUnresponsiveError", () => {
  test("keeps the operation and original error", () => {
    const cause = new Error("socket stopped answering");
    const error = new SandboxUnresponsiveError("process.execute", cause);

    expect(error.name).toBe("SandboxUnresponsiveError");
    expect(error.message).toBe("The sandbox stopped responding (process.execute)");
    expect(error.operation).toBe("process.execute");
    expect(error.cause).toBe(cause);
  });

  test("keeps the liveness message operation-free", () => {
    const error = new SandboxUnresponsiveError();

    expect(SANDBOX_STOPPED_RESPONDING_MESSAGE).toBe("The sandbox stopped responding");
    expect(error.message).toBe("The sandbox stopped responding");
  });

  test("recognizes another package copy by name", () => {
    const copiedError = new Error("copy");
    copiedError.name = "SandboxUnresponsiveError";

    expect(isSandboxUnresponsiveError(copiedError)).toBe(true);
    expect(isSandboxUnresponsiveError({ name: "SandboxUnresponsiveError" })).toBe(false);
    expect(isSandboxUnresponsiveError(new Error("other"))).toBe(false);
  });

  test("returns false when reading the error name throws", () => {
    const error = new Error("hostile error");
    Object.defineProperty(error, "name", {
      get() {
        throw new Error("name unavailable");
      },
    });

    expect(isSandboxUnresponsiveError(error)).toBe(false);
  });
});
