import { describe, expect, test } from "bun:test";
import { methods, type SessionNotification } from "@agentclientprotocol/sdk";
import type { ThreadEventReader } from "../src/acp";
import { BASE, fakeClient, initialize, newSession, textUpdates, withAgent } from "./acp-test-helpers";

function toolNative(
  runId: string,
  eventType: string,
  payload: unknown,
  options: { eventId?: string; partId?: string; parentSessionId?: string | null; seq?: number } = {},
) {
  return {
    runId,
    frame: {
      schemaVersion: 1,
      eventId: options.eventId ?? "tool-event",
      seq: options.seq ?? 1,
      provider: "opencode",
      eventType,
      native: {
        sessionId: options.parentSessionId ? "child" : "root",
        parentSessionId: options.parentSessionId ?? null,
        messageId: "answer",
        partId: options.partId ?? "part-tool-1",
        callId: "call-1",
      },
      payload,
    },
  };
}

function toolUpdates(updates: SessionNotification[]) {
  return updates.flatMap(({ update }) =>
    update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
      ? [update]
      : [],
  );
}

describe("UseAgent ACP tool updates", () => {
  test("streams pending, running, and completed once across a reconnect replay without changing text", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      onFrame("native", {
        runId,
        frame: {
          schemaVersion: 1, eventId: "step", seq: 1, provider: "opencode", eventType: "part.step-start",
          native: { sessionId: "root", parentSessionId: null, messageId: "answer", partId: "step-1", callId: null }, payload: {},
        },
      });
      onFrame("native", {
        runId,
        frame: {
          schemaVersion: 1, eventId: "text-1", seq: 2, provider: "opencode", eventType: "part.text",
          native: { sessionId: "root", parentSessionId: null, messageId: "answer", partId: "text-part-1", callId: null },
          payload: { text: "Checking " },
        },
      });
      const pending = toolNative(runId, "part.tool", { tool: "read", state: { status: "pending", input: { path: "src/app.ts" } } });
      const running = toolNative(runId, "part.tool.running", { tool: "read", state: { status: "running", input: { path: "src/app.ts" } } }, { seq: 3 });
      onFrame("native", pending);
      onFrame("native", pending);
      onFrame("native", running);
      onFrame("native", running);
      if (connections === 1) return;
      onFrame("native", toolNative(runId, "part.tool.completed", {
        tool: "read", state: { status: "completed", input: { path: "src/app.ts" }, output: "not emitted" },
      }, { seq: 4 }));
      onFrame("native", {
        runId,
        frame: {
          schemaVersion: 1, eventId: "text-2", seq: 5, provider: "opencode", eventType: "part.text",
          native: { sessionId: "root", parentSessionId: null, messageId: "answer", partId: "text-part-2", callId: null },
          payload: { text: "done" },
        },
      });
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, reconnectDelaysMs: [0],
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "inspect" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "read: src/app.ts", kind: "read", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "completed" },
      ]);
      expect(textUpdates(updates)).toEqual(["Checking ", "done"]);
      expect(connections).toBe(2);
    });
  });

  test("maps errors to failed", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "bash", state: { status: "running" } }));
      onFrame("native", toolNative(runId, "part.tool.error", { tool: "bash", state: { status: "error", output: "private output" } }, { seq: 2 }));
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "run" }] });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "bash", kind: "execute", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "failed" },
      ]);
    });
  });

  test("ignores directly stamped child tools and reduces a long command to its program", async () => {
    const command = `bun test ${"x".repeat(180)}`;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", toolNative(runId, "part.tool", { tool: "read", state: { input: { path: "child.ts" } } }, {
        eventId: "child-tool", partId: "child-part", parentSessionId: "root",
      }));
      onFrame("native", toolNative(runId, "part.tool", { tool: "mystery" }, {
        eventId: "unknown-tool", partId: "unknown-part", seq: 2,
      }));
      onFrame("native", toolNative(runId, "part.tool", { tool: "bash", state: { input: { command } } }, {
        eventId: "long-tool", partId: "long-part", seq: 3,
      }));
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "inspect" }] });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:unknown-part", title: "mystery", kind: "other", status: "pending" },
        { sessionUpdate: "tool_call", toolCallId: "run-1:long-part", title: "bash: bun", kind: "execute", status: "pending" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:unknown-part", status: "completed" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:long-part", status: "completed" },
      ]);
    });
  });

  test("completes an open tool before an end_turn settles", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "read", state: { status: "running" } }));
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "inspect" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "read", kind: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "completed" },
      ]);
    });
  });

  test("fails an open tool before a failed run rejects", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "read", state: { status: "running" } }));
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      readLifecycle: async ({ runId }) => ({
        id: runId, thread_id: "run-1", status: "failed", cancelled: false,
      }),
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "fail" }],
      }).then(() => null, (value) => value as Error);
      expect(error?.message).toContain("UseAgent run failed");
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "read", kind: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "failed" },
      ]);
    });
  });

  test("fails an open tool before exhausted reconnects reject", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "read", state: { status: "running" } }));
    };
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, reconnectDelaysMs: [0],
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "lose stream" }],
      }).then(() => null, (value) => value as Error);
      expect(error?.message).toContain("Lost the event stream");
      expect(connections).toBe(2);
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "read", kind: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "failed" },
      ]);
    });
  });

  test("leaves an open tool to the editor, which marks it itself, when the editor stops following", async () => {
    const started = Promise.withResolvers<void>();
    const readEvents: ThreadEventReader = ({ runId, onFrame, signal }) => new Promise((resolve) => {
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "bash", state: { status: "running" } }));
      started.resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const prompt = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "run" }],
      });
      await started.promise;
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      expect(await prompt).toEqual({ stopReason: "cancelled" });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "bash", kind: "execute", status: "in_progress" },
      ]);
    });
  });

  test("fails an open tool of a run that was stopped in the web app", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", toolNative(runId, "part.tool.running", { tool: "bash", state: { status: "running" } }));
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      readLifecycle: async ({ runId }) => ({
        id: runId, thread_id: "run-1", status: "failed", cancelled: true,
      }),
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "run" }],
      })).toEqual({ stopReason: "cancelled" });
      expect(toolUpdates(updates)).toEqual([
        { sessionUpdate: "tool_call", toolCallId: "run-1:part-tool-1", title: "bash", kind: "execute", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "run-1:part-tool-1", status: "failed" },
      ]);
    });
  });
});
