import { describe, expect, spyOn, test } from "bun:test";
import {
  AgentContext,
  RequestError,
  methods,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import { AgentClientError } from "@useagent/agent-client/api";
import {
  createUseAgentAcpAgent,
  runAcpServer,
  type ThreadEventReader,
} from "../src/acp";
import { BASE, completed, fakeClient, initialize, native, newSession, textUpdates, withAgent } from "./acp-test-helpers";

describe("UseAgent ACP agent", () => {
  test("literal initialize negotiates down to ACP v1 and advertises resume and load", async () => {
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents: completed }, async (agent) => {
      const result = await agent.request("initialize", {
        protocolVersion: 99,
        clientCapabilities: {},
        clientInfo: { name: "literal-test", version: "1.0.0" },
      });
      expect(result).toEqual({
        protocolVersion: 1,
        agentInfo: { name: "useagent", version: "0.0.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
        },
        authMethods: [],
      });
    });
  });

  test("literal initialize rejects a protocol version below v1", async () => {
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents: completed }, async (agent) => {
      const error = await agent.request("initialize", {
        protocolVersion: 0,
        clientCapabilities: {},
        clientInfo: { name: "literal-test", version: "1.0.0" },
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32022);
      expect(error?.data).toEqual({ requested: 0, supported: [1] });
    });
  });

  test("the first session call reports a missing USEAGENT_API_KEY", async () => {
    await withAgent({ baseUrl: BASE, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const error = await agent.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] })
        .then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32000);
      expect(error?.message).toContain("Set USEAGENT_API_KEY");
    });
  });

  test("literal session/new rejects non-empty mcpServers", async () => {
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents: completed }, async (agent) => {
      await initialize(agent);
      const error = await agent.request("session/new", {
        cwd: "/tmp",
        mcpServers: [{ name: "local", command: "/bin/true", args: [], env: [] }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32602);
      expect(error?.message).toContain("does not accept client MCP servers");
    });
  });

  test("session/new emits assistant narration but not prompt or memory text", async () => {
    const dispatched: unknown[] = [];
    const client = fakeClient({
      createRun: async (input) => {
        dispatched.push(input);
        return { runId: "thread-1", status: "running" };
      },
    });
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("snapshot", { runs: [{ id: runId, status: "completed" }] });
      onFrame("native", native(runId, "echo", "part.text", { text: "Inspect this" }, { messageId: "user" }));
      onFrame("native", native(runId, "memory", "part.text", { text: "secret memory" }, { messageId: "memory" }));
      onFrame("native", native(runId, "step", "part.step.started", {}, { messageId: "answer" }));
      onFrame("native", native(runId, "text-1", "part.text", { text: "Hello " }, { messageId: "answer" }));
      onFrame("native", native(runId, "t3-start", "t3.message.started", {
        role: "assistant", turnId: "turn-1",
      }, { messageId: "t3-answer" }));
      onFrame("native", native(runId, "t3-user", "t3.message.updated", {
        role: "user", turnId: "turn-1", text: "not assistant",
      }, { messageId: "t3-answer", seq: 2 }));
      onFrame("native", native(runId, "text-2", "t3.message.updated", {
        role: "assistant", turnId: "turn-1", text: "world",
      }, { messageId: "t3-answer", seq: 3 }));
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client, readEvents, newSessionId: () => "local-1" }, async (agent, updates) => {
      await initialize(agent);
      expect(await newSession(agent)).toBe("local-1");
      const result = await agent.request(methods.agent.session.prompt, {
        sessionId: "local-1",
        prompt: [
          { type: "text", text: "Inspect this" },
          { type: "resource_link", name: "issue", uri: "https://example.test/issue" },
        ],
      });
      expect(dispatched).toEqual([{ prompt: "Inspect this\nhttps://example.test/issue", idempotencyKey: expect.any(String) }]);
      expect(textUpdates(updates)).toEqual(["Hello ", "world"]);
      expect(result).toEqual({ stopReason: "end_turn" });
    });
  });

  test("a genuinely failed run rejects the prompt as a JSON-RPC error", async () => {
    const failed: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents: failed,
      readLifecycle: async ({ runId }) => ({
        id: runId, thread_id: "run-1", status: "failed", cancelled: false,
      }),
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "fail" }] })
        .then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("UseAgent run failed");
    });
  });

  test("a failed run with cancelled lifecycle maps to the ACP cancelled stop reason", async () => {
    const failed: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents: failed,
      readLifecycle: async ({ runId }) => ({
        id: runId, thread_id: "run-1", status: "failed", cancelled: true,
      }),
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "stop" }],
      })).toEqual({ stopReason: "cancelled" });
    });
  });

  test("a lifecycle read error preserves the failed-run JSON-RPC error", async () => {
    const failed: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents: failed,
      readLifecycle: async () => { throw new Error("lifecycle unavailable"); },
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "fail" }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("UseAgent run failed");
    });
  });

  test("a never-resolving lifecycle read becomes a failed-run error at the bound", async () => {
    const failed: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents: failed,
      readLifecycle: async () => new Promise(() => {}),
      lifecycleReadTimeoutMs: 5,
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "fail" }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32603);
      expect(error?.message).toContain("UseAgent run failed");
    });
  });

  test("session/cancel aborts a pending failed-run lifecycle read and settles cancelled", async () => {
    const entered = Promise.withResolvers<AbortSignal>();
    const lifecycle = Promise.withResolvers<{
      id: string; thread_id: string; status: "failed"; cancelled: boolean;
    }>();
    const failed: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "failed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents: failed,
      readLifecycle: async ({ signal }) => {
        entered.resolve(signal);
        return lifecycle.promise;
      },
      lifecycleReadTimeoutMs: 1_000,
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const prompt = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "fail then cancel" }],
      });
      const signal = await entered.promise;
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      expect(await Promise.race([prompt, Bun.sleep(100).then(() => null)]))
        .toEqual({ stopReason: "cancelled" });
      expect(signal.aborted).toBe(true);
      lifecycle.resolve({ id: "run-1", thread_id: "run-1", status: "failed", cancelled: false });
      await Bun.sleep(0);
    });
  });

  test("an already-terminal dispatch result settles the turn", async () => {
    let streamReads = 0;
    const client = fakeClient({
      createRun: async () => ({ runId: "already-done", status: "completed" }),
    });
    const readEvents: ThreadEventReader = async () => { streamReads++; };
    await withAgent({ baseUrl: BASE, client, readEvents }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request("session/prompt", {
        sessionId: id,
        prompt: [{ type: "text", text: "already finished" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(streamReads).toBe(1);
    });
  });

  test("a second prompt replies to the latest run in the same thread", async () => {
    const calls: unknown[] = [];
    const client = fakeClient({
      createRun: async (input) => { calls.push(["create", input]); return { runId: "thread-1", status: "running" }; },
      reply: async (parent, input) => { calls.push(["reply", parent, input]); return { runId: "run-2", status: "running" }; },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "first" }] });
      await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "second" }] });
      expect(calls).toEqual([
        ["create", { prompt: "first", idempotencyKey: expect.any(String) }],
        ["reply", "thread-1", { prompt: "second", idempotencyKey: expect.any(String) }],
      ]);
    });
  });

  test("session/cancel stops following and reports that the cloud run continues", async () => {
    const started = Promise.withResolvers<void>();
    const waiting: ThreadEventReader = ({ signal }) => new Promise((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents: waiting }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const prompt = agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "wait" }] });
      await started.promise;
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      expect(await prompt).toEqual({ stopReason: "cancelled" });
      expect(textUpdates(updates)).toEqual([
        "Stopped following this run. The cloud run keeps going and can be stopped in the web app: https://cloud.test/session/run-1",
      ]);
    });
  });

  test("a second prompt is rejected while the first prompt is dispatching", async () => {
    const entered = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<{ runId: string; status: string }>();
    const client = fakeClient({
      createRun: async () => {
        entered.resolve();
        return dispatched.promise;
      },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const first = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "first" }],
      });
      await entered.promise;
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "second" }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.message).toContain("already running");
      dispatched.resolve({ runId: "thread-dispatch", status: "running" });
      expect(await first).toEqual({ stopReason: "end_turn" });
    });
  });

  test("session/cancel during dispatch returns cancelled without opening the stream", async () => {
    const entered = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<{ runId: string; status: string }>();
    let streamReads = 0;
    const client = fakeClient({
      createRun: async () => {
        entered.resolve();
        return dispatched.promise;
      },
    });
    const readEvents: ThreadEventReader = async () => { streamReads++; };
    await withAgent({ baseUrl: BASE, client, readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const prompt = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "wait" }],
      });
      await entered.promise;
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      dispatched.resolve({ runId: "thread-dispatch", status: "running" });
      expect(await prompt).toEqual({ stopReason: "cancelled" });
      expect(streamReads).toBe(0);
      expect(textUpdates(updates)).toEqual([
        "Stopped following this prompt. A cloud run may still start and can be stopped in the UseAgent web app.",
      ]);
    });
  });

  test("a dispatch failure clears the active prompt placeholder", async () => {
    let calls = 0;
    const client = fakeClient({
      createRun: async () => {
        calls++;
        if (calls === 1) throw new Error("dispatch failed");
        return { runId: "retry", status: "running" };
      },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "first" }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.message).toContain("dispatch failed");
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "retry" }],
      })).toEqual({ stopReason: "end_turn" });
    });
  });

  test("a prompt whose response was lost is sent again under its key, so it starts one run", async () => {
    const sent: { prompt: string; idempotencyKey: string }[] = [];
    const lost = new AgentClientError("network_error", "The connection was closed");
    const refused = new AgentClientError("http_error", "POST /api/runs -> HTTP 402", 402);
    const answers = [lost, null, lost, null, refused];
    const send = async (input: { prompt: string; idempotencyKey: string }) => {
      sent.push(input);
      const failure = answers.shift();
      if (failure) throw failure;
      return { runId: `run-${sent.length}`, status: "running" };
    };
    const client = fakeClient({ createRun: send, reply: (_parentRunId, input) => send(input) });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const sessionId = await newSession(agent);
      const ask = () => agent.request(methods.agent.session.prompt, {
        sessionId, prompt: [{ type: "text", text: "rename the files" }],
      });
      expect(await ask()).toEqual({ stopReason: "end_turn" });
      expect(await ask()).toEqual({ stopReason: "end_turn" });
      // The same words sent again by the person are another prompt.
      expect(sent.map(({ idempotencyKey }) => sent.findIndex((first) => first.idempotencyKey === idempotencyKey))).toEqual([0, 0, 2, 2]);
      // What the server refused is not asked twice.
      const error = await ask().then(() => null, (value) => value as RequestError);
      expect(error?.message).toContain("HTTP 402");
      expect(sent).toHaveLength(5);
    });
  });

  test("literal session/resume continues from the latest run in a thread", async () => {
    const calls: unknown[] = [];
    const client = fakeClient({
      getThread: async () => ({ runs: [{ id: "thread-9" }, { id: "run-2" }, { id: "run-3" }] }),
      reply: async (parent, input) => { calls.push([parent, input]); return { runId: "next", status: "running" }; },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      expect(await agent.request("session/resume", {
        sessionId: "thread-9", cwd: "/tmp", mcpServers: [],
      })).toEqual({});
      await agent.request(methods.agent.session.prompt, { sessionId: "thread-9", prompt: [{ type: "text", text: "continue" }] });
      expect(calls).toEqual([["run-3", { prompt: "continue", idempotencyKey: expect.any(String) }]]);
    });
  });

  test("literal concurrent resumes reserve the session until the latest run is installed", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const replies: string[] = [];
    let threadReads = 0;
    let eventReaders = 0;
    const client = fakeClient({
      getThread: async () => {
        threadReads++;
        entered.resolve();
        await release.promise;
        return { runs: [{ id: "thread-race" }, { id: "latest-race" }] };
      },
      reply: async (parent) => {
        replies.push(parent);
        return { runId: "next-race", status: "running" };
      },
    });
    const readEvents: ThreadEventReader = async (request) => {
      eventReaders++;
      await completed(request);
    };
    await withAgent({ baseUrl: BASE, client, readEvents }, async (agent) => {
      await initialize(agent);
      const firstResume = agent.request("session/resume", {
        sessionId: "thread-race", cwd: "/tmp", mcpServers: [],
      });
      await entered.promise;
      const secondResume = agent.request("session/resume", {
        sessionId: "thread-race", cwd: "/tmp", mcpServers: [],
      }).then(() => null, (value) => value as RequestError);
      const earlyPrompt = agent.request("session/prompt", {
        sessionId: "thread-race", prompt: [{ type: "text", text: "too soon" }],
      }).then(() => null, (value) => value as RequestError);
      const [resumeError, promptError] = await Promise.all([secondResume, earlyPrompt]);
      expect(resumeError?.code).toBe(-32600);
      expect(resumeError?.message).toContain("still being resumed");
      expect(promptError?.code).toBe(-32600);
      expect(promptError?.message).toContain("still being resumed");
      expect(threadReads).toBe(1);
      expect(replies).toEqual([]);
      expect(eventReaders).toBe(0);

      release.resolve();
      expect(await firstResume).toEqual({});
      expect(await agent.request("session/prompt", {
        sessionId: "thread-race", prompt: [{ type: "text", text: "continue" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(replies).toEqual(["latest-race"]);
      expect(eventReaders).toBe(1);
    });
  });

  test("session/resume rejects an active prompt and refreshes it in place once idle", async () => {
    const started = Promise.withResolvers<void>();
    let reads = 0;
    let threadReads = 0;
    const replies: string[] = [];
    const readEvents: ThreadEventReader = ({ runId, onFrame, signal }) => {
      reads++;
      if (reads > 1) {
        onFrame("done", { runId, status: "completed" });
        onFrame("canonical-complete", { complete: { runId } });
        return Promise.resolve();
      }
      started.resolve();
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    };
    const client = fakeClient({
      getThread: async () => {
        threadReads++;
        return { runs: [{ id: "thread-active" }, { id: "latest" }] };
      },
      reply: async (parent) => {
        replies.push(parent);
        return { runId: "next", status: "running" };
      },
    });
    await withAgent({
      baseUrl: BASE, client, readEvents, newSessionId: () => "thread-active",
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const first = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "wait" }],
      });
      await started.promise;
      const error = await agent.request(methods.agent.session.resume, {
        sessionId: id, cwd: "/tmp", mcpServers: [],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.message).toContain("A prompt is already running in this session");
      expect(threadReads).toBe(0);
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      expect(await first).toEqual({ stopReason: "cancelled" });

      expect(await agent.request(methods.agent.session.resume, {
        sessionId: id, cwd: "/tmp", mcpServers: [],
      })).toEqual({});
      expect(threadReads).toBe(1);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "continue" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(replies.at(-1)).toBe("latest");
    });
  });

  test("session/resume rejects path-like ids without requesting them", async () => {
    let requests = 0;
    const client = fakeClient({
      getThread: async () => {
        requests++;
        return { runs: [{ id: "unexpected" }] };
      },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      for (const sessionId of ["x/uploads", "../config"]) {
        const error = await agent.request(methods.agent.session.resume, {
          sessionId, cwd: "/tmp", mcpServers: [],
        }).then(() => null, (value) => value as RequestError);
        expect(error?.code).toBe(-32002);
      }
      expect(requests).toBe(0);
    });
  });

  test("session/resume maps a missing thread to session not found and releases its reservation", async () => {
    let attempts = 0;
    const client = fakeClient({
      getThread: async () => {
        attempts++;
        if (attempts === 1) throw { status: 404 };
        return { runs: [{ id: "missing" }, { id: "recovered-latest" }] };
      },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const error = await agent.request(methods.agent.session.resume, {
        sessionId: "missing", cwd: "/tmp", mcpServers: [],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32002);
      expect(await agent.request(methods.agent.session.resume, {
        sessionId: "missing", cwd: "/tmp", mcpServers: [],
      })).toEqual({});
      expect(attempts).toBe(2);
    });
  });

  test("unsupported prompt content is rejected before dispatch", async () => {
    let dispatches = 0;
    const client = fakeClient({ createRun: async () => { dispatches++; return { runId: "x", status: "running" }; } });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32602);
      expect(dispatches).toBe(0);
    });
  });

  test("literal session/prompt rejects a blank prompt before dispatch", async () => {
    let dispatches = 0;
    const client = fakeClient({
      createRun: async () => {
        dispatches++;
        return { runId: "unexpected", status: "running" };
      },
    });
    await withAgent({ baseUrl: BASE, client, readEvents: completed }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request("session/prompt", {
        sessionId: id,
        prompt: [{ type: "text", text: " \n\t " }],
      }).then(() => null, (value) => value as RequestError);
      expect(error?.code).toBe(-32602);
      expect(error?.message).toContain("prompt must contain text");
      expect(dispatches).toBe(0);
    });
  });

  test("a pending approval emits one web notice and never requests ACP permission", async () => {
    let permissionRequests = 0;
    const approval: ThreadEventReader = async ({ runId, onFrame }) => {
      const frame = native(runId, "approval-1", "approval.requested", { id: "request-1", sessionID: "native" });
      frame.frame.provider = "t3";
      onFrame("native", frame);
      onFrame("native", frame);
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents: approval }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      await agent.request(methods.agent.session.prompt, { sessionId: id, prompt: [{ type: "text", text: "approve" }] });
      expect(textUpdates(updates)).toEqual([
        "Approval required. Approve it in the UseAgent web app: https://cloud.test/session/run-1",
      ]);
      expect(permissionRequests).toBe(0);
    }, () => permissionRequests++);
  });

  test("a dropped stream reconnects, dedupes replayed text, and completes", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      onFrame("native", native(runId, "step", "part.step.started", {}, { messageId: "answer" }));
      onFrame("native", native(runId, "text-1", "part.text", { text: "Hello " }, { messageId: "answer" }));
      if (connections === 1) return;
      onFrame("native", native(runId, "text-2", "part.text", { text: "world" }, { messageId: "answer" }));
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, reconnectDelaysMs: [0],
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "reconnect" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(connections).toBe(2);
      expect(textUpdates(updates)).toEqual(["Hello ", "world"]);
    });
  });

  test("a stream dropped after the run ended is read again, so no answer ends half way", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      if (connections === 2) {
        onFrame("snapshot", { runs: [{ id: runId, status: "completed", summary: "The total is 42." }] });
        return;
      }
      onFrame("native", native(runId, "step", "part.step.started", {}, { messageId: "answer" }));
      const text = connections === 1 ? "The total is " : "The total is 42.";
      onFrame("native", native(runId, "text", "part.text", { text }, { messageId: "answer", seq: connections }));
      if (connections === 1) return;
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      // The third connection comes long after the wait for late text is over.
      baseUrl: BASE, client: fakeClient(), readEvents, snapshotSettleMs: 1, reconnectDelaysMs: [0, 40],
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "add it up" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(textUpdates(updates)).toEqual(["The total is ", "42."]);
    });
  });

  test("resume and snapshot frames do not reset the reconnect budget", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      onFrame("resume", { canonicalAfter: 0, reset: true, epoch: "test" });
      onFrame("snapshot", { runs: [{ id: runId, status: "running" }] });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      reconnectDelaysMs: [0, 0, 0, 0],
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "many drops" }],
      }).then(() => null, (value) => value as RequestError);
      expect(connections).toBe(5);
      expect(error?.message).toContain("cloud run may still be going");
    });
  });

  test("replayed native and canonical history does not reset the reconnect budget", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      onFrame("run", { run: { id: runId, status: "completed" } });
      onFrame("native", native(runId, "same-step", "part.step.started", {}, {
        messageId: "answer", seq: 4,
      }));
      onFrame("native", native(runId, "same-text", "part.text", { text: "History" }, {
        messageId: "answer", seq: 5,
      }));
      onFrame("canonical", {
        event: { runId, eventId: "same-canonical", deliverySeq: 9, revision: 1 },
      });
      onFrame("done", { runId, status: "completed" });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      reconnectDelaysMs: [0, 0, 0, 0],
    }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await Promise.race([
        agent.request(methods.agent.session.prompt, {
          sessionId: id, prompt: [{ type: "text", text: "replayed history" }],
        }).then(() => null, (value) => value as RequestError),
        Bun.sleep(100).then(() => new Error("prompt did not settle within the bound")),
      ]);
      expect(connections).toBe(5);
      expect(error?.message).toContain("cloud run may still be going");
      expect(textUpdates(updates)).toEqual(["History"]);
    });
  });

  test("repeated stream failures report that the cloud run may still be going", async () => {
    let connections = 0;
    const readEvents: ThreadEventReader = async () => {
      connections++;
      throw new Error("disconnected");
    };
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, reconnectDelaysMs: [0, 0, 0, 0],
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "fail stream" }],
      }).then(() => null, (value) => value as RequestError);
      expect(connections).toBe(5);
      expect(error?.message).toContain("cloud run may still be going");
      expect(error?.message).toContain("https://cloud.test/session/run-1");
    });
  });

  test("a non-OK thread-events response uses the bounded reconnect path", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("unavailable", { status: 503 }),
    );
    try {
      await withAgent({
        baseUrl: BASE,
        apiKey: "uak_test_only",
        client: fakeClient(),
        reconnectDelaysMs: [0, 0, 0, 0],
      }, async (agent) => {
        await initialize(agent);
        const id = await newSession(agent);
        const error = await agent.request("session/prompt", {
          sessionId: id,
          prompt: [{ type: "text", text: "HTTP failure" }],
        }).then(() => null, (value) => value as RequestError);
        expect(fetchSpy.mock.calls).toHaveLength(5);
        expect(error?.message).toContain("cloud run may still be going");
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a refused stream is not asked for again", async () => {
    for (const status of [401, 403, 404]) {
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
        new Response("no", { status })) as unknown as typeof fetch);
      try {
        await withAgent({
          baseUrl: BASE, apiKey: "uak_test_only", client: fakeClient(), reconnectDelaysMs: [0, 0, 0, 0],
        }, async (agent) => {
          await initialize(agent);
          const id = await newSession(agent);
          const error = await agent.request("session/prompt", {
            sessionId: id,
            prompt: [{ type: "text", text: "revoked" }],
          }).then(() => null, (value) => value as RequestError);
          expect({ status, calls: fetchSpy.mock.calls.length }).toEqual({ status, calls: 1 });
          expect(error?.message).toContain("cloud run may still be going");
        });
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });

  test("a malformed SSE data line is skipped without ending the turn", async () => {
    const body = [
      "event: native\n",
      "data: not-json\n\n",
      "event: done\n",
      'data: {"runId":"run-1","status":"completed"}\n\n',
      "event: canonical-complete\n",
      'data: {"complete":{"runId":"run-1"}}\n\n',
    ].join("");
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }));
    try {
      await withAgent({
        baseUrl: BASE,
        apiKey: "uak_test_only",
        client: fakeClient(),
      }, async (agent, updates) => {
        await initialize(agent);
        const id = await newSession(agent);
        expect(await agent.request("session/prompt", {
          sessionId: id,
          prompt: [{ type: "text", text: "malformed frame" }],
        })).toEqual({ stopReason: "end_turn" });
        expect(fetchSpy.mock.calls).toHaveLength(1);
        expect(textUpdates(updates)).toEqual([]);
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a terminal run frame settles after the bounded canonical wait", async () => {
    const readEvents: ThreadEventReader = ({ runId, onFrame, signal }) => new Promise((resolve) => {
      onFrame("run", { run: { id: runId, status: "completed" } });
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, snapshotSettleMs: 1,
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "already done" }],
      })).toEqual({ stopReason: "end_turn" });
    });
  });

  test("a run that streamed no text ends with its saved answer, any other run with its text alone", async () => {
    const saved = (id: string) => ({ id, status: "completed", summary: "The 3 files are renamed." });
    const ends = {
      run: (id: string) => ({ run: saved(id) }),
      snapshot: (id: string) => ({ runs: [saved(id)] }),
    };
    for (const [event, payload] of Object.entries(ends)) {
      for (const streamed of [[], ["All done."]]) {
        const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
          onFrame("native", native(runId, "step", "part.step.started", {}, { messageId: "answer" }));
          for (const text of streamed) onFrame("native", native(runId, "text", "part.text", { text }, { messageId: "answer" }));
          onFrame(event, payload(runId));
          onFrame("canonical-complete", { complete: { runId } });
        };
        await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
          await initialize(agent);
          const sessionId = await newSession(agent);
          expect(await agent.request(methods.agent.session.prompt, {
            sessionId, prompt: [{ type: "text", text: "rename the files" }],
          })).toEqual({ stopReason: "end_turn" });
          expect(textUpdates(updates)).toEqual(streamed.length > 0 ? streamed : ["The 3 files are renamed."]);
        });
      }
    }
  });

  test("done keeps late native revisions until canonical completion", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "completed" });
      onFrame("native", native(runId, "late-step", "part.step.started", {}, { messageId: "answer" }));
      onFrame("native", native(runId, "late-text", "part.text", { text: "Late" }, { messageId: "answer" }));
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "late revision" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(textUpdates(updates)).toEqual(["Late"]);
    });
  });

  test("done settles after the bounded wait when canonical completion is absent", async () => {
    const readEvents: ThreadEventReader = ({ runId, onFrame, signal }) => new Promise((resolve) => {
      onFrame("done", { runId, status: "completed" });
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, snapshotSettleMs: 1,
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "no canonical" }],
      })).toEqual({ stopReason: "end_turn" });
    });
  });

  test("frames after canonical settlement cannot emit updates", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
      onFrame("native", native(runId, "after-step", "part.step.started", {}, { messageId: "answer" }));
      onFrame("native", native(runId, "after-text", "part.text", { text: "Too late" }, { messageId: "answer" }));
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "settle" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(textUpdates(updates)).toEqual([]);
    });
  });

  test("a rejected update notification cannot strand the prompt", async () => {
    const notify = spyOn(AgentContext.prototype, "notify");
    notify.mockRejectedValueOnce(new Error("client stopped accepting updates"));
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      onFrame("native", native(runId, "step", "part.step.started", {}, { messageId: "answer" }));
      onFrame("native", native(runId, "text", "part.text", { text: "ignored" }, { messageId: "answer" }));
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    try {
      await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent) => {
        await initialize(agent);
        const id = await newSession(agent);
        const result = await Promise.race([
          agent.request(methods.agent.session.prompt, {
            sessionId: id, prompt: [{ type: "text", text: "notify" }],
          }),
          Bun.sleep(100).then(() => null),
        ]);
        expect(result).toEqual({ stopReason: "end_turn" });
      });
    } finally {
      notify.mockRestore();
    }
  });

  test("a terminal snapshot settles after the bounded canonical wait", async () => {
    const readEvents: ThreadEventReader = ({ runId, onFrame, signal }) => new Promise((resolve) => {
      onFrame("snapshot", { runs: [{ id: runId, status: "completed" }] });
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await withAgent({
      baseUrl: BASE, client: fakeClient(), readEvents, snapshotSettleMs: 1,
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "snapshot done" }],
      })).toEqual({ stopReason: "end_turn" });
    });
  });

  test("questions and gateway approvals each emit one web-app notice", async () => {
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      const question = native(runId, "question-1", "question.asked", { id: "q1" }, { provider: "opencode" });
      const approval = native(runId, "gateway-1", "gateway.approval.requested", { requestId: "a1" }, { provider: "useagent" });
      onFrame("native", question);
      onFrame("native", question);
      onFrame("native", approval);
      onFrame("native", approval);
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({ baseUrl: BASE, client: fakeClient(), readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "ask" }],
      });
      expect(textUpdates(updates)).toEqual([
        "The agent asked a question. Answer it in the UseAgent web app: https://cloud.test/session/run-1",
        "Approval required. Approve it in the UseAgent web app: https://cloud.test/session/run-1",
      ]);
    });
  });

  test("the stdio transport writes only newline-delimited JSON-RPC", async () => {
    let input!: ReadableStreamDefaultController<Uint8Array>;
    const output: string[] = [];
    const wrote = Promise.withResolvers<void>();
    const stream = ndJsonStream(
      new WritableStream({ write(chunk) { output.push(new TextDecoder().decode(chunk)); wrote.resolve(); } }),
      new ReadableStream({ start(controller) { input = controller; } }),
    );
    const server = runAcpServer(createUseAgentAcpAgent({ baseUrl: BASE, client: fakeClient(), readEvents: completed }), stream);
    input.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n'));
    await wrote.promise;
    input.close();
    await server;
    const lines = output.join("").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(expect.objectContaining({ jsonrpc: "2.0", id: 1 }));
  });
});
