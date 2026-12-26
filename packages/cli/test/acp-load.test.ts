import { expect, test } from "bun:test";
import { methods, type ClientContext } from "@agentclientprotocol/sdk";
import { AgentClientError } from "@useagent/agent-client/api";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEventReader } from "../src/acp";
import { readThreadEvents } from "../src/acp-http";
import { AcpSessionMap } from "../src/acp-sessions";
import { BASE, completed, fakeClient, initialize, native, withAgent } from "./acp-test-helpers";

const load = (agent: ClientContext, sessionId = "root-run") =>
  agent.request(methods.agent.session.load, { sessionId, cwd: "/tmp", mcpServers: [] });
const root = { id: "root-run", prompt: "Inspect the project", status: "completed" };
const end = { threadId: "root-run" };
const step = native("root-run", "step", "part.step", {});
const answer = native("root-run", "text", "part.text", { text: "I found it." }, { seq: 2 });

function tool(
  eventType: string,
  seq: number,
  parentSessionId?: string,
  partId = parentSessionId ? "child-read-part" : "read-part",
) {
  const payload = native("root-run", partId, eventType, {
    tool: "read", state: { input: { file_path: "README.md" } },
  }, { seq, parentSessionId, sessionId: parentSessionId ? "child" : "native" });
  return { ...payload, frame: { ...payload.frame, native: { ...payload.frame.native, partId } } };
}

test("load replays stored turns in order before its response and replies to the same thread", async () => {
  const state = await mkdtemp(join(tmpdir(), "useagent-acp-load-"));
  try {
    await new AcpSessionMap(state).remember("editor-session", "root-run");
    const replies: Array<[string, string]> = [];
    const readEvents: ThreadEventReader = async (request) => {
      expect(request.threadId).toBe("root-run");
      if (request.runId === "new-reply") return completed(request);
      const { onFrame } = request;
      onFrame("snapshot", { ...end, runs: [root, {
        id: "second-run", prompt: "What next?", status: "completed", summary: "Run the tests.",
      }] });
      onFrame("native", step);
      onFrame("native", answer);
      onFrame("native", tool("part.tool.running", 3));
      onFrame("native", tool("part.tool.completed", 4));
      onFrame("history-end", end);
    };
    await withAgent({
      baseUrl: BASE, sessionStateDir: state, readEvents,
      client: fakeClient({
        reply: async (parent, input) => {
          replies.push([parent, input.prompt]);
          return { runId: "new-reply", status: "running" };
        },
      }),
    }, async (agent, updates) => {
      expect((await initialize(agent)).agentCapabilities?.loadSession).toBe(true);
      expect(await load(agent, "editor-session")).toEqual({});
      expect(updates.every(({ sessionId }) => sessionId === "editor-session")).toBe(true);
      expect(updates.map(({ update }) => update)).toEqual([
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
        { sessionUpdate: "tool_call", toolCallId: "read-part", title: "read: README.md", kind: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "read-part", status: "completed" },
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "What next?" } },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Run the tests." } },
      ]);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: "editor-session", prompt: [{ type: "text", text: "Continue" }],
      })).toEqual({ stopReason: "end_turn" });
    });
    expect(replies).toEqual([["second-run", "Continue"]]);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("load reports an unknown session with the same error as resume", async () => {
  let reads = 0;
  const missing = () => new AgentClientError("http_error", "missing thread", 404);
  await withAgent({
    baseUrl: BASE, client: fakeClient({ getThread: async () => { throw missing(); } }),
    readEvents: async () => { reads++; throw missing(); },
  }, async (agent, updates) => {
    await initialize(agent);
    const error = { code: -32002, message: "Resource not found", data: { sessionId: "missing" } };
    await expect(load(agent, "missing")).rejects.toMatchObject(error);
    await expect(agent.request(methods.agent.session.resume, {
      sessionId: "missing", cwd: "/tmp", mcpServers: [],
    })).rejects.toMatchObject(error);
    expect(reads).toBe(1);
    expect(updates).toEqual([]);
  });
});

test("load skips malformed frames, duplicates, and subagent output", async () => {
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const wire = [
    frame("snapshot", { ...end, runs: [null, {}, root, root, {
      id: "child-run", prompt: "Hidden child prompt", child_session: true,
    }] }),
    frame("history-end", {}),
    "event: native\ndata: {malformed\n\n",
    frame("native", { runId: "root-run", frame: { eventType: "part.text" } }),
    frame("native", { ...answer, frame: { ...answer.frame, payload: null } }),
    frame("native", native("child-run", "child-step", "part.step", {})),
    frame("native", native("child-run", "child-answer", "part.text", { text: "Hidden child run" })),
    frame("native", step),
    frame("native", answer),
    frame("native", { ...answer, frame: { ...answer.frame, payload: { text: "duplicate identity" } } }),
    frame("native", native("root-run", "sub-step", "part.step", {}, { parentSessionId: "parent", sessionId: "child", messageId: "sub" })),
    frame("native", native("root-run", "sub-text", "part.text", { text: "Hidden subagent text" }, { parentSessionId: "parent", sessionId: "child", messageId: "sub" })),
    frame("native", tool("part.tool.completed", 3, "parent")),
    frame("native", tool("part.tool.completed", 4)),
    frame("native", tool("part.tool.completed", 4)),
    frame("history-end", end),
  ].join("");
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: (request) => readThreadEvents({ ...request, fetch: async () => new Response(wire) }),
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
      { sessionUpdate: "tool_call", toolCallId: "read-part", title: "read: README.md", kind: "read", status: "completed" },
    ]);
  });
});

test("load replays an active run's text and finished tools, then gives the web link", async () => {
  let replayAborted = false;
  const readEvents: ThreadEventReader = async (request) => {
    const { runId, onFrame, signal } = request;
    if (runId === "reply-run") {
      onFrame("native", step);
      onFrame("native", answer);
      onFrame("native", native("root-run", "late-text", "part.text", { text: "Late old output" }, { seq: 5 }));
      onFrame("native", native(runId, "reply-step", "part.step", {}));
      onFrame("native", native(runId, "reply-text", "part.text", { text: "Reply output" }, { seq: 2 }));
      return completed(request);
    }
    onFrame("snapshot", { ...end, runs: [{ ...root, status: "running" }] });
    onFrame("native", step);
    onFrame("native", answer);
    onFrame("native", tool("part.tool.running", 3));
    onFrame("native", tool("part.tool.running", 4, undefined, "finished-read"));
    onFrame("native", tool("part.tool.completed", 5, undefined, "finished-read"));
    onFrame("native", tool("part.tool.error", 6, undefined, "failed-read"));
    onFrame("native", tool("part.tool", 7, undefined, "pending-read"));
    onFrame("history-end", end);
    onFrame("native", tool("part.tool.completed", 8));
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
      replayAborted = true;
      resolve();
    }, { once: true }));
  };
  await withAgent({
    baseUrl: BASE, readEvents, client: fakeClient({
      reply: async (parent) => {
        expect(parent).toBe("root-run");
        return { runId: "reply-run", status: "running" };
      },
    }),
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(replayAborted).toBe(true);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
      { sessionUpdate: "tool_call", toolCallId: "finished-read", title: "read: README.md", kind: "read", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "failed-read", title: "read: README.md", kind: "read", status: "failed" },
      { sessionUpdate: "agent_message_chunk", content: {
        type: "text", text: "This run is still going. Follow it in the UseAgent web app: https://cloud.test/session/root-run",
      } },
    ]);
    await agent.request(methods.agent.session.prompt, {
      sessionId: "root-run", prompt: [{ type: "text", text: "Follow up" }],
    });
    expect(updates.slice(5).map(({ update }) => update)).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply output" } },
    ]);
  });
});

test("load retries a truncated replay without emitting partial or duplicate history", async () => {
  let reads = 0;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), reconnectDelaysMs: [0],
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...end, runs: [root] });
      onFrame("native", step);
      onFrame("native", answer);
      if (++reads === 2) onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(reads).toBe(2);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
    ]);
  });
});

test("load stops retrying after the reconnect budget is exhausted", async () => {
  let reads = 0;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), reconnectDelaysMs: [0],
    readEvents: async () => {
      reads++;
      throw new Error("network closed");
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await expect(load(agent)).rejects.toMatchObject({ message: "Internal error: Lost the UseAgent conversation history stream" });
    expect(reads).toBe(2);
    expect(updates).toEqual([]);
  });
});

test("load keeps reading while frames arrive past the idle limit", async () => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 120,
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...end, runs: [root] });
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(30);
        onFrame("canonical", {});
      }
      onFrame("native", step);
      onFrame("native", answer);
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
    ]);
  });
});

test("load times out when the history stream goes silent before the snapshot", async () => {
  let aborted = false;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 25,
    readEvents: async ({ signal, onFrame }) => {
      onFrame("resume", end);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
        aborted = true;
        resolve();
      }, { once: true }));
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await expect(load(agent)).rejects.toMatchObject({ message: "Internal error: Timed out reading UseAgent conversation history" });
    expect(aborted).toBe(true);
    expect(updates).toEqual([]);
  });
});

test("load explains a missing history-end after the snapshot and resume still works", async () => {
  let aborted = false;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 25,
    readEvents: async ({ signal, onFrame }) => {
      onFrame("snapshot", { ...end, runs: [root] });
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
        aborted = true;
        resolve();
      }, { once: true }));
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await expect(load(agent)).rejects.toMatchObject({
      message: "Internal error: This UseAgent server did not mark the end of the conversation history. It may be older than this CLI. session/resume still works.",
    });
    expect(aborted).toBe(true);
    expect(await agent.request(methods.agent.session.resume, {
      sessionId: "root-run", cwd: "/tmp", mcpServers: [],
    })).toEqual({});
    expect(updates).toEqual([]);
  });
});

test("load closes unfinished tool rows for a failed run", async () => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...end, runs: [{ ...root, status: "failed" }] });
      onFrame("native", tool("part.tool.running", 1));
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "tool_call", toolCallId: "read-part", title: "read: README.md", kind: "read", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "read-part", status: "failed" },
    ]);
  });
});
