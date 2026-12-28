import { client as acpClient, methods, type AnyMessage, type ClientContext, type SessionNotification, type Stream } from "@agentclientprotocol/sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUseAgentAcpAgent,
  type AcpAgentDeps,
  type AcpRunsClient,
  type ThreadEventReader,
} from "../src/acp";

export const BASE = "https://cloud.test";

const stateDirectory = mkdtempSync(join(tmpdir(), "useagent-acp-tests-"));
let stateSequence = 0;
process.once("exit", () => rmSync(stateDirectory, { recursive: true, force: true }));

function streams(): [Stream, Stream] {
  const agentToClient = new TransformStream<AnyMessage, AnyMessage>();
  const clientToAgent = new TransformStream<AnyMessage, AnyMessage>();
  return [
    { readable: clientToAgent.readable, writable: agentToClient.writable },
    { readable: agentToClient.readable, writable: clientToAgent.writable },
  ];
}

export async function withAgent<T>(
  deps: AcpAgentDeps,
  run: (agent: ClientContext, updates: SessionNotification[]) => Promise<T>,
  onPermission?: () => void,
): Promise<T> {
  const updates: SessionNotification[] = [];
  const client = acpClient({ name: "test" })
    .onNotification(methods.client.session.update, ({ params }) => {
      updates.push(params);
    })
    .onRequest(methods.client.session.requestPermission, () => {
      onPermission?.();
      return { outcome: { outcome: "cancelled" } };
    });
  const [agentStream, clientStream] = streams();
  const server = createUseAgentAcpAgent({
    sessionStateDir: join(stateDirectory, `state-${stateSequence++}`),
    ...deps,
  }).connect(agentStream);
  try {
    return await client.connectWith(clientStream, (agent) => run(agent, updates));
  } finally {
    server.close();
  }
}

export async function initialize(agent: ClientContext) {
  return agent.request(methods.agent.initialize, {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });
}

export async function newSession(agent: ClientContext): Promise<string> {
  const response = await agent.request(methods.agent.session.new, { cwd: "/tmp", mcpServers: [] });
  return response.sessionId;
}

export function fakeClient(overrides: Partial<AcpRunsClient> = {}): AcpRunsClient {
  return {
    createRun: async () => ({ runId: "run-1", status: "running" }),
    reply: async () => ({ runId: "run-2", status: "running" }),
    getThread: async (rootRunId) => ({ runs: [{ id: rootRunId }] }),
    ...overrides,
  };
}

export function native(
  runId: string,
  eventId: string,
  eventType: string,
  payload: unknown,
  options: {
    provider?: string;
    messageId?: string;
    partId?: string | null;
    parentSessionId?: string | null;
    sessionId?: string;
    seq?: number;
  } = {},
) {
  return {
    runId,
    frame: {
      schemaVersion: 1,
      eventId,
      seq: options.seq ?? 1,
      provider: options.provider ?? (eventType === "approval.requested" || eventType.startsWith("t3.") ? "t3" : "pi"),
      eventType,
      native: {
        sessionId: options.sessionId ?? "native",
        parentSessionId: options.parentSessionId ?? null,
        messageId: options.messageId ?? "message",
        partId: options.partId ?? null,
        callId: null,
      },
      payload,
    },
  };
}

export const completed: ThreadEventReader = async ({ runId, onFrame }) => {
  onFrame("done", { runId, status: "completed" });
  onFrame("canonical-complete", { complete: { runId } });
};

export function textUpdates(updates: SessionNotification[]): string[] {
  return updates.flatMap(({ update }) =>
    update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
      ? [update.content.text]
      : [],
  );
}
