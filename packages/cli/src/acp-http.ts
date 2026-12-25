import { AgentClientError } from "@useagent/agent-client/api";
import { decodeApiRunLifecycle, type ApiRunLifecycle } from "@useagent/agent-client/wire";
import { readEventStream } from "./herdr";

type HttpFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ThreadEventRequest {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly threadId: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly fetch?: HttpFetch;
  readonly onFrame: (event: string, payload: Record<string, unknown>) => void;
}

export type ThreadEventReader = (request: ThreadEventRequest) => Promise<void>;

export interface RunLifecycleRequest {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly fetch?: HttpFetch;
}

export type RunLifecycleReader = (request: RunLifecycleRequest) => Promise<ApiRunLifecycle>;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function runUrl(request: { baseUrl: string; runId: string }, suffix: string): string {
  return `${request.baseUrl.replace(/\/+$/, "")}/api/runs/${encodeURIComponent(request.runId)}${suffix}`;
}

export const readThreadEvents: ThreadEventReader = async (request) => {
  const response = await (request.fetch ?? globalThis.fetch)(runUrl({ ...request, runId: request.threadId }, "/thread-events"), {
    headers: { Accept: "text/event-stream", Authorization: `Bearer ${request.apiKey}` },
    signal: request.signal,
  });
  if (!response.ok || !response.body) {
    throw new AgentClientError("http_error", `GET thread-events returned HTTP ${response.status}`, response.status);
  }
  await readEventStream(response.body, (event, data) => {
    try {
      const payload = record(JSON.parse(data));
      if (payload) request.onFrame(event, payload);
    } catch {
      // One malformed frame must not end the prompt stream.
    }
  });
};

export const readRunLifecycle: RunLifecycleReader = async (request) => {
  const response = await (request.fetch ?? globalThis.fetch)(runUrl(request, "?view=lifecycle"), {
    headers: { Accept: "application/json", Authorization: `Bearer ${request.apiKey}` },
    signal: request.signal,
  });
  if (!response.ok) throw new Error(`GET run lifecycle returned HTTP ${response.status}`);
  const lifecycle = decodeApiRunLifecycle(await response.json());
  if (!lifecycle || lifecycle.id !== request.runId) {
    throw new Error("GET run lifecycle returned an invalid body");
  }
  return lifecycle;
};
