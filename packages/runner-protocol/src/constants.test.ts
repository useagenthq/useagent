import { describe, expect, test } from "bun:test";
import { CLOSE_NOT_CONFIGURED, CLOSE_RUNNER_TOO_OLD, CLOSE_TOKEN_REJECTED, DEFAULT_COMMAND_SECONDS } from "./index";

describe("runner wire constants", () => {
  test("pins close codes and the command default", () => {
    expect(CLOSE_TOKEN_REJECTED).toBe(4401);
    expect(CLOSE_RUNNER_TOO_OLD).toBe(4426);
    expect(CLOSE_NOT_CONFIGURED).toBe(1013);
    expect(DEFAULT_COMMAND_SECONDS).toBe(600);
  });
});
