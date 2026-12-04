import { describe, expect, test } from "bun:test";
import {
  classifyTurnFailure,
  isTransientStreamDrop,
  turnFailureLogMessage,
} from "./turn-failure-classification";
import { SandboxUnresponsiveError } from "@useagent/sandbox-contract";

describe("turn failure classification", () => {
  test("gives an unresponsive sandbox one plain message and keeps the cause for logs", () => {
    const error = new SandboxUnresponsiveError(
      "process.execute",
      new Error("sandbox.exec did not answer within 605000 ms"),
    );

    expect(classifyTurnFailure(error)).toEqual({
      kind: "transient",
      resumable: true,
      label: "Computer stopped responding",
      summary: "This task's computer stopped responding. Send your message again.",
    });
    expect(turnFailureLogMessage(error)).toBe(
      "The sandbox stopped responding (process.execute): sandbox.exec did not answer within 605000 ms",
    );
  });

  test("classifies through a wrapper and logs the innermost sandbox failure", () => {
    const wrapped = new Error("outer failure", {
      cause: new SandboxUnresponsiveError("file.download", new Error("socket dropped")),
    });

    expect(classifyTurnFailure(wrapped)).toEqual({
      kind: "transient",
      resumable: true,
      label: "Computer stopped responding",
      summary: "This task's computer stopped responding. Send your message again.",
    });
    expect(turnFailureLogMessage(wrapped)).toBe(
      "The sandbox stopped responding (file.download): socket dropped",
    );
  });

  test("logs a self-referencing unresponsive error only once", () => {
    const error = new SandboxUnresponsiveError("process.execute");
    Object.defineProperty(error, "cause", { value: error });

    expect(turnFailureLogMessage(error)).toBe(
      "The sandbox stopped responding (process.execute)",
    );
  });

  test("does not classify a wrapper with an unrelated cause", () => {
    const wrapped = new Error("outer failure", { cause: new Error("disk failed") });

    expect(classifyTurnFailure(wrapped).summary).toBe("error: outer failure");
    expect(turnFailureLogMessage(wrapped)).toBe("outer failure");
  });

  test("stops safely when reading cause throws", () => {
    const error = new Error("outer failure");
    Object.defineProperty(error, "cause", {
      get() {
        throw new Error("cause unavailable");
      },
    });

    expect(classifyTurnFailure(error)).toEqual({
      kind: "provider",
      resumable: false,
      label: "Engine error",
      summary: "error: outer failure",
    });
    expect(turnFailureLogMessage(error)).toBe("outer failure");
  });

  test("bounds cause traversal and guards cycles", () => {
    const cycle = new Error("cycle");
    let causeReads = 0;
    Object.defineProperty(cycle, "cause", {
      get() {
        causeReads += 1;
        if (causeReads > 1) throw new Error("cycle revisited");
        return cycle;
      },
    });
    const tooDeep = new Error("one", {
      cause: new Error("two", {
        cause: new Error("three", {
          cause: new Error("four", {
            cause: new Error("five", {
              cause: new SandboxUnresponsiveError("process.execute", new Error("too deep")),
            }),
          }),
        }),
      }),
    });

    expect(classifyTurnFailure(cycle).summary).toBe("error: cycle");
    expect(causeReads).toBe(1);
    expect(classifyTurnFailure(tooDeep).summary).toBe("error: one");
  });

  test("stringifies non-Error log values", () => {
    expect(turnFailureLogMessage(undefined)).toBe("undefined");
  });

  test("classifies a dropped provider stream as transient and resumable", () => {
    const failure = classifyTurnFailure(
      new Error("The provider stream closed before the turn settled"),
    );
    expect(failure.kind).toBe("transient");
    expect(failure.resumable).toBe(true);
    expect(failure.summary).toContain("interrupted");
    expect(failure.summary).toContain("resume");
    // No em dashes in a user-visible summary.
    expect(failure.summary).not.toContain("—");
  });

  test("treats both other stream-drop markers as transient", () => {
    for (const message of [
      "The provider stream connection failed",
      "The provider thread subscription failed",
    ]) {
      expect(isTransientStreamDrop(new Error(message))).toBe(true);
      expect(classifyTurnFailure(new Error(message)).kind).toBe("transient");
    }
  });

  test("classifies a real provider error as non-transient and non-resumable", () => {
    const failure = classifyTurnFailure(
      new Error("model refused: content policy violation"),
    );
    expect(failure.kind).toBe("provider");
    expect(failure.resumable).toBe(false);
    // Mirrors the worker's existing `error: <message>` shape (truncated, single-spaced).
    expect(failure.summary).toBe("error: model refused: content policy violation");
  });

  test("collapses whitespace and truncates a long provider error summary", () => {
    const failure = classifyTurnFailure(new Error(`boom\n\t${"x".repeat(300)}`));
    expect(failure.kind).toBe("provider");
    expect(failure.summary.startsWith("error: boom ")).toBe(true);
    // "error: " (7) + 180 chars of payload.
    expect(failure.summary.length).toBe(7 + 180);
  });

  test("names a spent provider key plainly instead of relaying the refusal", () => {
    const failure = classifyTurnFailure(
      new Error('upstream 403: {"error":{"message":"Key limit exceeded","code":403}}'),
    );
    expect(failure.kind).toBe("provider");
    expect(failure.label).toBe("Provider key limit reached");
    expect(failure.summary).toContain("reached its spending limit");
    expect(failure.summary).not.toContain("—");
  });

  test("names a member key the gateway reported rejected, without the engine's wrapping", () => {
    const failure = classifyTurnFailure(new Error(
      'APIError: 401 {"type":"error","error":{"type":"authentication_error","message":"Your Anthropic key was rejected (expired or revoked). Reconnect it in Settings."}}',
    ));
    expect(failure).toEqual({
      kind: "provider",
      resumable: false,
      label: "Anthropic key rejected",
      summary: "Your Anthropic key was rejected (expired or revoked). Reconnect it in Settings.",
    });
  });

  test("names a model the account's zero data retention refused, never in OpenRouter's words", () => {
    const failure = classifyTurnFailure(new Error(
      'APIError: 404 {"error":{"message":"0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. ' +
        'We removed them for the following reasons: ZDR violation (account settings): 1 endpoint excluded","code":404}}',
    ));
    expect(failure).toEqual({
      kind: "provider",
      resumable: false,
      label: "Model blocked by privacy settings",
      summary: "This model can't run under the privacy settings of the OpenRouter account this task uses: " +
        "every service that hosts it may keep a copy of what you send. Pick another model.",
    });
    // A host the request itself ruled out is not that setting (the second reason's wording is illustrative).
    const mixed = classifyTurnFailure(new Error(
      "APIError: 404 0 endpoints out of 2 requested are available matching your guardrail restrictions and data policy. " +
        "We removed them for the following reasons: ZDR violation (account settings): 1 endpoint excluded, Provider not in only list (request): 1 endpoint excluded",
    ));
    expect(mixed.label).toBe("Engine error");
    // Nor is a request that asked for zero retention itself.
    const requested = classifyTurnFailure(new Error(
      "APIError: 404 0 endpoints out of 1 requested are available matching your guardrail restrictions and data policy. " +
        "We removed them for the following reasons: ZDR violation (request): 1 endpoint excluded",
    ));
    expect(requested.label).toBe("Engine error");
    // Words inside a secret the redactor takes out are not read.
    const zdr = "0 endpoints out of 1 requested are available. We removed them for the following reasons: ZDR violation (account settings): 1 endpoint excluded";
    const quoted = classifyTurnFailure(new Error(`invalid credential: token="${zdr}"`), (text) => text.replace(zdr, "[redacted]"));
    expect(quoted.label).toBe("Engine error");
  });

  test("falls back to a generic engine error for a message-less throw", () => {
    const failure = classifyTurnFailure(new Error(""));
    expect(failure.kind).toBe("provider");
    expect(failure.summary).toBe("engine error");
  });

  test("falls back to a generic engine error for nullish throws", () => {
    expect(classifyTurnFailure(undefined).summary).toBe("engine error");
    expect(classifyTurnFailure(null).summary).toBe("engine error");
  });

  test("does not treat an unrelated stream mention as transient", () => {
    expect(
      isTransientStreamDrop(new Error("stream parse error: invalid JSON frame")),
    ).toBe(false);
  });

  test("redacts provider credentials before they enter a durable failure summary", () => {
    const secret = "sk-or-v1-super-secret";
    const failure = classifyTurnFailure(
      new Error(`401 invalid API key ${secret}`),
      (text) => text.replaceAll(secret, "<redacted>"),
    );
    expect(failure.summary).toBe("error: 401 invalid API key <redacted>");
    expect(failure.summary).not.toContain(secret);
  });
});
