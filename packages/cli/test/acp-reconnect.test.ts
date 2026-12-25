import { describe, expect, test } from "bun:test";
import { RequestError, methods } from "@agentclientprotocol/sdk";
import type { ThreadEventReader } from "../src/acp";
import { BASE, fakeClient, initialize, newSession, withAgent } from "./acp-test-helpers";

describe("UseAgent ACP reconnects", () => {
  test("a new delta resets the reconnect budget once and its replay does not reset it again", async () => {
    let connections = 0;
    const delta = { runId: "run-1", text: "new progress" };
    const readEvents: ThreadEventReader = async ({ onFrame }) => {
      connections++;
      if (connections >= 2) onFrame("delta", delta);
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      reconnectDelaysMs: [0, 0],
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const error = await agent.request(methods.agent.session.prompt, {
        sessionId: id,
        prompt: [{ type: "text", text: "track delta replay" }],
      }).then(() => null, (value) => value as RequestError);
      expect(connections).toBe(4);
      expect(error?.message).toContain("cloud run may still be going");
    });
  });

  test("a positive reconnect delay reconnects and the run completes", async () => {
    let connections = 0;
    let firstEndedAt = 0;
    let reconnectedAt = 0;
    const readEvents: ThreadEventReader = async ({ runId, onFrame }) => {
      connections++;
      if (connections === 1) {
        firstEndedAt = performance.now();
        return;
      }
      reconnectedAt = performance.now();
      onFrame("done", { runId, status: "completed" });
      onFrame("canonical-complete", { complete: { runId } });
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      reconnectDelaysMs: [15],
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      expect(await agent.request(methods.agent.session.prompt, {
        sessionId: id,
        prompt: [{ type: "text", text: "reconnect after delay" }],
      })).toEqual({ stopReason: "end_turn" });
      expect(connections).toBe(2);
      expect(reconnectedAt - firstEndedAt).toBeGreaterThanOrEqual(10);
    });
  });

  test("session/cancel aborts a pending reconnect delay and settles cancelled promptly", async () => {
    let connections = 0;
    const firstConnectionEnded = Promise.withResolvers<void>();
    const readEvents: ThreadEventReader = async () => {
      connections++;
      firstConnectionEnded.resolve();
    };
    await withAgent({
      baseUrl: BASE,
      client: fakeClient(),
      readEvents,
      reconnectDelaysMs: [1_000],
    }, async (agent) => {
      await initialize(agent);
      const id = await newSession(agent);
      const prompt = agent.request(methods.agent.session.prompt, {
        sessionId: id,
        prompt: [{ type: "text", text: "cancel reconnect wait" }],
      });
      await firstConnectionEnded.promise;
      await Bun.sleep(5);
      await agent.notify(methods.agent.session.cancel, { sessionId: id });
      expect(await Promise.race([prompt, Bun.sleep(100).then(() => null)]))
        .toEqual({ stopReason: "cancelled" });
      expect(connections).toBe(1);
    });
  });
});
