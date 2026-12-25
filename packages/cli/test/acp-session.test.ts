import { describe, expect, test } from "bun:test";
import { methods, RequestError } from "@agentclientprotocol/sdk";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEventReader } from "../src/acp";
import {
  BASE,
  completed,
  fakeClient,
  initialize,
  newSession,
  textUpdates,
  withAgent,
} from "./acp-test-helpers";

describe("UseAgent ACP session identity", () => {
  test("same-process resume accepts the session/new id after a prompt", async () => {
    const threadRequests: string[] = [];
    const replies: string[] = [];
    const client = fakeClient({
      createRun: async () => ({ runId: "thread-root", status: "running" }),
      getThread: async (threadId) => {
        threadRequests.push(threadId);
        return { runs: [{ id: "thread-root" }, { id: "latest-run" }] };
      },
      reply: async (parentRunId) => {
        replies.push(parentRunId);
        return { runId: "reply-run", status: "running" };
      },
    });
    await withAgent({
      baseUrl: BASE,
      client,
      readEvents: completed,
      newSessionId: () => "local-session",
    }, async (agent) => {
      await initialize(agent);
      expect(await newSession(agent)).toBe("local-session");
      await agent.request(methods.agent.session.prompt, {
        sessionId: "local-session", prompt: [{ type: "text", text: "first" }],
      });
      expect(await agent.request(methods.agent.session.resume, {
        sessionId: "local-session", cwd: "/tmp", mcpServers: [],
      })).toEqual({});
      await agent.request(methods.agent.session.prompt, {
        sessionId: "local-session", prompt: [{ type: "text", text: "continued" }],
      });
      expect(threadRequests).toEqual(["thread-root"]);
      expect(replies).toEqual(["latest-run"]);
    });
  });

  test("a fresh agent resumes the original session/new id from the durable map", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-restart-"));
    const stateDirectory = join(directory, "acp-sessions");
    try {
      await withAgent({
        baseUrl: BASE,
        client: fakeClient({
          createRun: async () => ({ runId: "restart-root", status: "running" }),
        }),
        readEvents: completed,
        newSessionId: () => "editor-session",
        sessionStateDir: stateDirectory,
      }, async (agent) => {
        await initialize(agent);
        expect(await newSession(agent)).toBe("editor-session");
        await agent.request(methods.agent.session.prompt, {
          sessionId: "editor-session", prompt: [{ type: "text", text: "before restart" }],
        });
      });

      const threadRequests: string[] = [];
      const replies: string[] = [];
      await withAgent({
        baseUrl: BASE,
        client: fakeClient({
          getThread: async (threadId) => {
            threadRequests.push(threadId);
            return { runs: [{ id: "restart-root" }, { id: "latest-before-restart" }] };
          },
          reply: async (parentRunId) => {
            replies.push(parentRunId);
            return { runId: "after-restart", status: "running" };
          },
        }),
        readEvents: completed,
        sessionStateDir: stateDirectory,
      }, async (agent) => {
        await initialize(agent);
        expect(await agent.request(methods.agent.session.resume, {
          sessionId: "editor-session", cwd: "/tmp", mcpServers: [],
        })).toEqual({});
        await agent.request(methods.agent.session.prompt, {
          sessionId: "editor-session", prompt: [{ type: "text", text: "after restart" }],
        });
      });
      expect(threadRequests).toEqual(["restart-root"]);
      expect(replies).toEqual(["latest-before-restart"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a corrupt state file starts fresh and a known thread id still works", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-corrupt-"));
    const stateDirectory = join(directory, "acp-sessions");
    await mkdir(stateDirectory);
    await writeFile(join(stateDirectory, "known-thread.json"), "{not-json", "utf8");
    try {
      const threadRequests: string[] = [];
      await withAgent({
        baseUrl: BASE,
        client: fakeClient({
          getThread: async (threadId) => {
            threadRequests.push(threadId);
            return { runs: [{ id: threadId }] };
          },
        }),
        readEvents: completed,
        sessionStateDir: stateDirectory,
      }, async (agent) => {
        await initialize(agent);
        expect(await agent.request(methods.agent.session.resume, {
          sessionId: "known-thread", cwd: "/tmp", mcpServers: [],
        })).toEqual({});
        expect(await agent.request(methods.agent.session.prompt, {
          sessionId: "known-thread", prompt: [{ type: "text", text: "continue" }],
        })).toEqual({ stopReason: "end_turn" });
      });
      expect(threadRequests).toEqual(["known-thread"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("an unwritable state path never prevents prompts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-unwritable-"));
    const parentFile = join(directory, "not-a-directory");
    await writeFile(parentFile, "occupied", "utf8");
    try {
      const replies: string[] = [];
      await withAgent({
        baseUrl: BASE,
        client: fakeClient({
          createRun: async () => ({ runId: "unpersisted-root", status: "running" }),
          reply: async (parentRunId) => {
            replies.push(parentRunId);
            return { runId: "unpersisted-reply", status: "running" };
          },
        }),
        readEvents: completed,
        newSessionId: () => "unpersisted-session",
        sessionStateDir: parentFile,
      }, async (agent) => {
        await initialize(agent);
        const id = await newSession(agent);
        expect(await agent.request(methods.agent.session.prompt, {
          sessionId: id, prompt: [{ type: "text", text: "first" }],
        })).toEqual({ stopReason: "end_turn" });
        expect(await agent.request(methods.agent.session.prompt, {
          sessionId: id, prompt: [{ type: "text", text: "second" }],
        })).toEqual({ stopReason: "end_turn" });
      });
      expect(replies).toEqual(["unpersisted-root"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("UseAgent ACP dispatch cancellation", () => {
  test("cancel settles a never-resolving dispatch and preserves reply ordering", async () => {
    const entered = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<{ runId: string; status: string }>();
    const replies: string[] = [];
    const client = fakeClient({
      createRun: async () => {
        entered.resolve();
        return dispatched.promise;
      },
      reply: async (parentRunId) => {
        replies.push(parentRunId);
        return { runId: "reply-after-cancel", status: "running" };
      },
    });
    let streamReads = 0;
    const readEvents: ThreadEventReader = async (request) => {
      streamReads++;
      await completed(request);
    };
    await withAgent({ baseUrl: BASE, client, readEvents }, async (agent, updates) => {
      await initialize(agent);
      const id = await newSession(agent);
      const first = agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "slow dispatch" }],
      });
      await entered.promise;
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      const cancelled = await Promise.race([
        first,
        Bun.sleep(100).then(() => null),
      ]);
      expect(cancelled).toEqual({ stopReason: "cancelled" });
      await Bun.sleep(0);
      expect(textUpdates(updates)).toEqual([
        "Stopped following this prompt. A cloud run may still start and can be stopped in the UseAgent web app.",
      ]);

      const busy = await agent.request(methods.agent.session.prompt, {
        sessionId: id, prompt: [{ type: "text", text: "too soon" }],
      }).then(() => null, (value) => value as RequestError);
      expect(busy?.message).toContain("already running");

      dispatched.resolve({ runId: "late-root", status: "running" });
      let accepted: { stopReason: string } | null = null;
      for (let attempt = 0; attempt < 50 && !accepted; attempt++) {
        accepted = await agent.request(methods.agent.session.prompt, {
          sessionId: id, prompt: [{ type: "text", text: "after dispatch" }],
        }).catch(async (error) => {
          if (!(error instanceof RequestError) || !error.message.includes("already running")) throw error;
          await Bun.sleep(2);
          return null;
        });
      }
      expect(accepted).toEqual({ stopReason: "end_turn" });
      expect(replies).toEqual(["late-root"]);
      expect(streamReads).toBe(1);
    });
  });
});
