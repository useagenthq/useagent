import { expect, spyOn, test } from "bun:test";
import { methods, RequestError, type ClientContext, type SessionUpdate } from "@agentclientprotocol/sdk";
import { AgentClientError, createAgentClient } from "@useagent/agent-client/api";
import type { ApiRun } from "@useagent/agent-client/wire";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEventReader } from "../src/acp";
import { readThreadEvents } from "../src/acp-http";
import { AcpSessionMap } from "../src/acp-sessions";
import { BASE, completed, fakeClient, initialize, native, textUpdates, withAgent } from "./acp-test-helpers";

const resume = (agent: ClientContext, sessionId: string) =>
  agent.request(methods.agent.session.resume, { sessionId, cwd: "/tmp", mcpServers: [] });
const load = (agent: ClientContext, sessionId = "root-run") =>
  agent.request(methods.agent.session.load, { sessionId, cwd: "/tmp", mcpServers: [] });
const root = {
  id: "root-run", prompt: "Inspect the project", status: "completed", summary: null,
  model: "model", engine: "pi", duration_ms: null, project_id: null, repo: null, repos: [], repo_specs: [],
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  org_id: null, user_id: null, parent_run_id: null, child_session: false,
  thread_id: "root-run", engine_session_id: null, sandbox_id: null, resolved_resources: [], memory_scope: "org",
  skill_id: null, skill_version: null, skill_content_hash: null, uploads: [], steps: [],
} satisfies ApiRun;
const historyNotice: SessionUpdate = {
  sessionUpdate: "agent_message_chunk",
  content: {
    type: "text",
    text: "This UseAgent server did not send the saved conversation, so it is not shown here. New prompts continue the same thread.",
  },
};
const end = { threadId: "root-run" };
/** A server that marks the end of the saved history says so in its snapshot. */
const opening = { ...end, historyEnd: true };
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
      onFrame("snapshot", { ...opening, runs: [{ ...root, summary: "I found it." }, {
        ...root, id: "second-run", prompt: "What next?", status: "completed", summary: "Run the tests.",
      }] });
      onFrame("native", step);
      onFrame("native", native(root.id, "progress", "part.text", { text: "Checking the project." }, { seq: 2 }));
      onFrame("native", tool("part.tool.running", 3));
      onFrame("native", tool("part.tool.completed", 4));
      onFrame("native", tool("part.tool.running", 5, undefined, "unfinished-read"));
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
        { sessionUpdate: "tool_call", toolCallId: "root-run:read-part", title: "read: README.md", kind: "read", status: "completed" },
        { sessionUpdate: "tool_call", toolCallId: "root-run:unfinished-read", title: "read: README.md", kind: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "root-run:unfinished-read", status: "completed" },
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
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

test.each([401, 403, 404])("load reports the same error as resume for HTTP %i", async (status) => {
  let reads = 0;
  const sessionId = "missing";
  await withAgent({
    baseUrl: BASE, reconnectDelaysMs: [0],
    client: fakeClient({
      getThread: async () => { throw new AgentClientError("http_error", "thread lookup refused", status); },
    }),
    readEvents: async () => {
      reads++;
      throw new AgentClientError("http_error", "history stream refused", status);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    const expected = await resume(agent, sessionId).catch((error: unknown) => error);
    if (!(expected instanceof RequestError)) throw new Error("Expected resume to fail");
    if (status === 404) {
      expect(expected).toMatchObject({
        code: -32002, message: "Resource not found", data: { sessionId },
      });
    }
    await expect(load(agent, sessionId)).rejects.toMatchObject({ code: expected.code, message: expected.message, data: expected.data });
    expect(reads).toBe(1);
    expect(updates).toEqual([]);
  });
});

test("load skips malformed frames, duplicates, and subagent output", async () => {
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const malformedTool = tool("part.tool.completed", 1, undefined, "bad-tool");
  const wire = [
    frame("snapshot", { ...opening, runs: [null, {}, root, root, {
      ...root, id: "child-run", prompt: "Hidden child prompt", status: "completed", child_session: true,
    }] }),
    frame("history-end", {}),
    "event: native\ndata: {malformed\n\n",
    frame("native", { runId: "root-run", frame: { eventType: "part.tool.completed" } }),
    frame("native", {
      ...malformedTool,
      frame: { ...malformedTool.frame, payload: null },
    }),
    frame("native", { ...tool("part.tool.completed", 2, undefined, "child-run-tool"), runId: "child-run" }),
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
      { sessionUpdate: "tool_call", toolCallId: "root-run:read-part", title: "read: README.md", kind: "read", status: "completed" },
    ]);
  });
});

test("load replays an active run's finished tools, then gives the web link", async () => {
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
    onFrame("snapshot", { ...opening, runs: [{ ...root, status: "running", summary: "Partial answer." }] });
    onFrame("native", step);
    onFrame("native", answer);
    onFrame("native", tool("part.tool.running", 3));
    onFrame("native", tool("part.tool.running", 4, undefined, "finished-read"));
    onFrame("native", tool("part.tool.error", 5, undefined, "failed-read"));
    onFrame("native", tool("part.tool.completed", 6, undefined, "finished-read"));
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
      { sessionUpdate: "tool_call", toolCallId: "root-run:finished-read", title: "read: README.md", kind: "read", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "root-run:failed-read", title: "read: README.md", kind: "read", status: "failed" },
      { sessionUpdate: "agent_message_chunk", content: {
        type: "text", text: "This run is still going. Follow it in the UseAgent web app: https://cloud.test/session/root-run",
      } },
    ]);
    await agent.request(methods.agent.session.prompt, {
      sessionId: "root-run", prompt: [{ type: "text", text: "Follow up" }],
    });
    expect(updates.slice(4).map(({ update }) => update)).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply output" } },
    ]);
  });
});

test("load retries a truncated replay without emitting partial or duplicate history", async () => {
  let reads = 0;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), reconnectDelaysMs: [0],
    readEvents: async ({ onFrame }) => {
      reads++;
      onFrame("snapshot", { ...opening, runs: [{ ...root, summary: reads === 1 ? "Partial history." : "I found it." }] });
      if (reads === 2) onFrame("history-end", end);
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

test.each([true, false])("load checks whether the session exists after reconnects are exhausted (%p)", async (exists) => {
  let reads = 0;
  await withAgent({
    baseUrl: BASE, reconnectDelaysMs: [0],
    client: fakeClient({ getThread: async () => ({ runs: exists ? [root] : [] }) }),
    readEvents: async () => {
      reads++;
      throw new Error("network closed");
    },
  }, async (agent, updates) => {
    await initialize(agent);
    if (exists) {
      expect(await load(agent)).toEqual({});
      expect(updates.map(({ update }) => update)).toEqual([historyNotice]);
    } else {
      const error = { code: -32002, message: "Resource not found", data: { sessionId: "root-run" } };
      await expect(resume(agent, "root-run")).rejects.toMatchObject(error);
      await expect(load(agent)).rejects.toMatchObject(error);
      expect(updates).toEqual([]);
    }
    expect(reads).toBe(2);
  });
});

test("load pauses the idle deadline during a reconnect backoff longer than the idle limit", async () => {
  let reads = 0;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), reconnectDelaysMs: [180],
    historyReadTimeoutMs: 100, historyOverallTimeoutMs: 1_000,
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [{ ...root, summary: "I found it." }] });
      if (++reads === 1) return;
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(reads).toBe(2);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I found it." } },
    ]);
  });
});

test("load keeps reading while frames arrive past the idle limit", async () => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 120, historyOverallTimeoutMs: 1_000,
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [{ ...root, summary: "I found it." }] });
      for (let i = 0; i < 6; i++) {
        await Bun.sleep(30);
        onFrame("canonical", {});
      }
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

test("load falls back when a connection sends no frames", async () => {
  let aborted = false;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 25, historyOverallTimeoutMs: 1_000,
    readEvents: async ({ signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
        aborted = true;
        resolve();
      }, { once: true }));
    },
  }, async (agent, updates) => {
    await initialize(agent);
    const started = performance.now();
    expect(await load(agent)).toEqual({});
    expect(performance.now() - started).toBeLessThan(700);
    expect(aborted).toBe(true);
    expect(updates.map(({ update }) => update)).toEqual([historyNotice]);
  });
});

test("load aborts a stalled fallback fetch and releases a resumed session", async () => {
  const stalled = Promise.withResolvers<Response>();
  let lookups = 0;
  let aborted = false;
  const replies: string[] = [];
  const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (url === `${BASE}/api/runs/${root.id}?thread=1`) {
      if (++lookups === 1) return Response.json({ thread: [root] });
      const signal = init?.signal;
      return await new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true });
        void stalled.promise.then(resolve);
      });
    }
    expect(url).toBe(`${BASE}/api/runs`);
    replies.push(JSON.parse(String(init?.body)).parent_run_id);
    return Response.json({ id: "reply-run", status: "running" });
  };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeFetch, {
    preconnect: globalThis.fetch.preconnect,
  }));
  try {
    await withAgent({
      baseUrl: BASE, apiKey: "test-key", reconnectDelaysMs: [], historyReadTimeoutMs: 25,
      readEvents: async (request) => {
        if (request.runId === "reply-run") return completed(request);
      },
    }, async (agent, updates) => {
      await initialize(agent);
      await resume(agent, root.id);
      const loading = load(agent).then(() => null, (error: unknown) => error);
      try {
        const outcome = await Promise.race([loading, Bun.sleep(500).then(() => "load is still pending")]);
        expect(outcome).toMatchObject({ code: -32603, message: "Internal error: UseAgent thread lookup timed out" });
        expect(await agent.request(methods.agent.session.prompt, {
          sessionId: root.id, prompt: [{ type: "text", text: "Continue" }],
        })).toEqual({ stopReason: "end_turn" });
        expect(replies).toEqual([root.id]);
        expect(updates).toEqual([]);
        expect(aborted).toBe(true);
      } finally {
        stalled.resolve(Response.json({ thread: [root] }));
        await loading;
      }
    });
  } finally {
    fetch.mockRestore();
  }
});

test("resume waits for a thread lookup beyond the load fallback deadline", async () => {
  const lookup = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const client = createAgentClient({
    fetch: async (_url, init) => {
      waiting.resolve();
      await lookup.promise;
      expect(init?.signal).toBeUndefined();
      return Response.json({ thread: [root] });
    },
  });
  await withAgent({ baseUrl: BASE, client, historyReadTimeoutMs: 25 }, async (agent, updates) => {
    await initialize(agent);
    const restoring = resume(agent, root.id).catch((error: unknown) => error);
    await waiting.promise;
    try {
      expect(await Promise.race([restoring, Bun.sleep(75).then(() => "still waiting")])).toBe("still waiting");
    } finally {
      lookup.resolve();
      await restoring;
    }
    expect(await restoring).toEqual({});
    expect(updates).toEqual([]);
  });
});

test("load falls back from silent history and the next prompt replies to the thread's latest run", async () => {
  const state = await mkdtemp(join(tmpdir(), "useagent-acp-load-"));
  const lookups: string[] = [];
  const replies: Array<[string, string]> = [];
  let aborted = false;
  try {
    await new AcpSessionMap(state).remember("editor-session", "root-run");
    await withAgent({
      baseUrl: BASE, sessionStateDir: state, historyReadTimeoutMs: 25, historyOverallTimeoutMs: 1_000,
      client: fakeClient({
        getThread: async (threadId) => {
          lookups.push(threadId);
          return { runs: [root, { id: "latest-run" }] };
        },
        reply: async (parent, input) => {
          replies.push([parent, input.prompt]);
          return { runId: "reply-run", status: "running" };
        },
      }),
      readEvents: async (request) => {
        expect(request.threadId).toBe("root-run");
        const { runId, signal, onFrame } = request;
        if (runId === "reply-run") {
          onFrame("native", native(runId, "reply-step", "part.step", {}));
          onFrame("native", native(runId, "reply-text", "part.text", { text: "Reply output" }, { seq: 2 }));
          return completed(request);
        }
        onFrame("snapshot", { ...opening, runs: [root] });
        onFrame("native", step);
        onFrame("native", answer);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true }));
      },
    }, async (agent, updates) => {
      await initialize(agent);
      expect(await load(agent, "editor-session")).toEqual({});
      expect(aborted).toBe(true);
      expect(lookups).toEqual(["root-run"]);
      expect(updates).toEqual([{ sessionId: "editor-session", update: historyNotice }]);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: "editor-session", prompt: [{ type: "text", text: "Continue" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(replies).toEqual([["latest-run", "Continue"]]);
      expect(textUpdates(updates.slice(1))).toEqual(["Reply output"]);
    });
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test.each([null, "The run stopped."])("load closes unfinished tool rows for a failed run with summary %p", async (summary) => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [{ ...root, status: "failed", summary }] });
      onFrame("native", tool("part.tool.running", 1));
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "tool_call", toolCallId: "root-run:read-part", title: "read: README.md", kind: "read", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "root-run:read-part", status: "failed" },
      ...(summary ? [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } } satisfies SessionUpdate] : []),
    ]);
  });
});

test("load skips a completed tool whose session is identified as a child later in replay", async () => {
  const childTool = tool("part.tool.completed", 1, undefined, "child-read");
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [root] });
      onFrame("native", {
        ...childTool,
        frame: { ...childTool.frame, native: { ...childTool.frame.native, sessionId: "child" } },
      });
      onFrame("native", native(root.id, "child-start", "session.started", {}, {
        seq: 2, sessionId: "child", parentSessionId: "native",
      }));
      onFrame("native", tool("part.tool.completed", 3));
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: root.prompt } },
      { sessionUpdate: "tool_call", toolCallId: "root-run:read-part", title: "read: README.md", kind: "read", status: "completed" },
    ]);
  });
});

test("load keeps a later frame's tool details when a completed run saved no terminal frame", async () => {
  const pending = native("root-run", "late-read", "part.tool", { tool: "read", state: {} }, { seq: 2 });
  const running = native("root-run", "late-read", "part.tool.running", {
    tool: "read", state: { input: { file_path: "README.md" } },
  }, { seq: 3 });
  const withPart = (frame: typeof pending) => ({
    ...frame, frame: { ...frame.frame, native: { ...frame.frame.native, partId: "late-read" } },
  });
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [root] });
      onFrame("native", withPart(pending));
      onFrame("native", withPart(running));
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect the project" } },
      { sessionUpdate: "tool_call", toolCallId: "root-run:late-read", title: "read", kind: "read", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "root-run:late-read", title: "read: README.md", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "root-run:late-read", status: "completed" },
    ]);
  });
});

test.each(["childSessionID", "childSessionId"])("load skips a child tool identified only by a saved snapshot step (%s)", async (field) => {
  const childTool = tool("part.tool.completed", 1, undefined, "child-read");
  const row = {
    ...root,
    steps: [{
      id: "spawn", run_id: root.id, idx: 0, kind: "task", label: "Subtask", chip: null,
      code_json: `{"native":{"sessionID":"native","${field}":"child"}}`,
      created_at: root.created_at,
    }],
  };
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [row] });
      onFrame("native", {
        ...childTool,
        frame: { ...childTool.frame, native: { ...childTool.frame.native, sessionId: "child", parentSessionId: null } },
      });
      onFrame("native", tool("part.tool.completed", 2));
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: root.prompt } },
      { sessionUpdate: "tool_call", toolCallId: "root-run:read-part", title: "read: README.md", kind: "read", status: "completed" },
    ]);
  });
});

function plan(runId: string, eventType: string, seq: number) {
  const payload = native(runId, "plan-event", eventType, { tool: "todowrite", input: { todos: [] } }, { seq });
  return { ...payload, frame: { ...payload.frame, native: { ...payload.frame.native, callId: "pi-plan" } } };
}

test("load and the next prompt scope reused native tool IDs by run", async () => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async (request) => {
      const { onFrame, runId } = request;
      if (runId === "run-2") {
        onFrame("native", plan(runId, "part.tool.running", 1));
        onFrame("native", plan(runId, "part.tool.completed", 2));
        return completed(request);
      }
      onFrame("snapshot", { ...opening, runs: [root, { ...root, id: "second-run" }] });
      for (const savedRunId of ["root-run", "second-run"]) {
        onFrame("native", plan(savedRunId, "part.tool.running", 1));
        onFrame("native", plan(savedRunId, "part.tool.completed", 2));
      }
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    await agent.request(methods.agent.session.prompt, {
      sessionId: "root-run", prompt: [{ type: "text", text: "Continue" }],
    });
    expect(updates.flatMap(({ update }) =>
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [[update.sessionUpdate, update.toolCallId]]
        : [],
    )).toEqual([
      ["tool_call", "root-run:pi-plan"],
      ["tool_call", "second-run:pi-plan"],
      ["tool_call", "run-2:pi-plan"],
      ["tool_call_update", "run-2:pi-plan"],
    ]);
  });
});

test("load does not wait for an older server, whose snapshot does not say that the end will be marked", async () => {
  let reads = 0;
  let aborted = false;
  await withAgent({
    // Waiting for either limit would outlast this test.
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 60_000, historyOverallTimeoutMs: 60_000,
    readEvents: async ({ signal, onFrame }) => {
      reads += 1;
      onFrame("snapshot", { ...end, runs: [root] });
      onFrame("native", step);
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      aborted = true;
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect({ reads, aborted }).toEqual({ reads: 1, aborted: true });
    expect(updates.map(({ update }) => update)).toEqual([historyNotice]);
  });
});

test("load reaches its overall deadline while live frames keep coming and the end is never marked", async () => {
  let aborted = false;
  let streamedFor = 0;
  await withAgent({
    baseUrl: BASE, client: fakeClient(), historyReadTimeoutMs: 120, historyOverallTimeoutMs: 180,
    readEvents: async ({ signal, onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [root] });
      await new Promise<void>((resolve) => {
        const started = performance.now();
        const interval = setInterval(() => onFrame("canonical", {}), 15);
        // Bound the fixture even if the loader never imposes a cap.
        const fallback = setTimeout(finish, 600);
        function finish() {
          clearInterval(interval);
          clearTimeout(fallback);
          signal.removeEventListener("abort", finish);
          aborted = signal.aborted;
          streamedFor = performance.now() - started;
          resolve();
        }
        signal.addEventListener("abort", finish, { once: true });
      });
    },
  }, async (agent, updates) => {
    await initialize(agent);
    expect(await load(agent)).toEqual({});
    expect(aborted).toBe(true);
    expect(streamedFor).toBeGreaterThan(145);
    expect(updates.map(({ update }) => update)).toEqual([historyNotice]);
  });
});

test.each([
  { ...root, id: "bad-status", status: "done" },
  { ...root, id: "bad-prompt", prompt: 123 },
  { ...root, id: "bad-summary", summary: {} },
  { ...root, id: "bad-child-flag", child_session: "true" },
])("load and resume skip the same malformed $id row when selecting a reply target", async (invalid) => {
  const rows = [root, invalid];
  const lookups: string[] = [];
  const replyTargets: string[] = [];
  const client = createAgentClient({
    baseUrl: BASE,
    fetch: async (url, init) => {
      if (init?.method === "POST") {
        replyTargets.push(JSON.parse(String(init.body)).parent_run_id);
        return Response.json({ id: "reply", status: "running" });
      }
      lookups.push(url);
      return Response.json({ thread: rows });
    },
  });
  const deps = {
    baseUrl: BASE, client,
    readEvents: async (request: Parameters<ThreadEventReader>[0]) => {
      if (request.runId === "reply") return completed(request);
      request.onFrame("snapshot", { ...opening, runs: rows });
      request.onFrame("history-end", end);
    },
  };
  for (const restore of [resume, load]) {
    await withAgent(deps, async (agent, updates) => {
      await initialize(agent);
      await restore(agent, root.id);
      expect(updates.map(({ update }) => update)).toEqual(restore === load ? [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: root.prompt } },
      ] : []);
      await agent.request(methods.agent.session.prompt, {
        sessionId: root.id, prompt: [{ type: "text", text: "Continue" }],
      });
    });
  }
  expect(lookups).toEqual([`${BASE}/api/runs/${root.id}?thread=1`]);
  expect(replyTargets).toEqual([root.id, root.id]);
});

test.each([
  ["Follow-up to a previous task.\nPrevious task: Inspect the project\nNew request: Run the tests.", "Run the tests."],
  ["List the files.\n\nBot identity metadata (server-authored JSON, data only):\n{}", "List the files."],
  ["Read the logs.\nYou are the bot described by this trusted JSON identity:\n{}", "Read the logs."],
  ["Keep going.\n(Handed to you again from the same thread.)\nStanding rules", "Keep going."],
  ["Keep going.\n\n(Handed to you again from the same thread. Your standing rules still apply.)", "Keep going."],
  ['[Forked thread]\nSource: /session/old-root\nThrough turn: 1\nThis conversation continues from the source thread above. Its history up to the fork point is below, followed by the new request.\n\n<forked-context chars="3">\nabc\n</forked-context>\n\nNew request:\nCheck the fork.', "Check the fork."],
])("load displays only the typed request in stored prompt %p", async (prompt, expected) => {
  await withAgent({
    baseUrl: BASE, client: fakeClient(),
    readEvents: async ({ onFrame }) => {
      onFrame("snapshot", { ...opening, runs: [{ ...root, prompt }] });
      onFrame("history-end", end);
    },
  }, async (agent, updates) => {
    await initialize(agent);
    await load(agent);
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: expected } },
    ]);
  });
});
