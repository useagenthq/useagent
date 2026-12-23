import { createHash } from "node:crypto";
import type {
  SandboxCreateOptions,
  SandboxExecuteResult,
  SandboxFileSystem,
  SandboxHandle,
  SandboxInventory,
  SandboxLabelStore,
  SandboxPreviewLink,
  SandboxProcess,
  SandboxProvider,
  SandboxProviderPorts,
  SandboxPtyHandle,
  SandboxSession,
} from "@useagent/sandbox-contract";
import { SandboxNotFoundError, memorySandboxLabelStore } from "@useagent/sandbox-contract";

/** Floo's public control-plane API. */
export const FLOO_API_URL = "https://api.getfloo.com";
export const FLOO_PREVIEW_DOMAIN = "getfloo.com";
export const FLOO_MAX_TUNNELS = 8;
export const FLOO_DEFAULT_PREVIEW_PORTS = [3000, 3001, 3002, 3003, 5173, 6080, 8000, 8080] as const;

export interface FlooApiConfig {
  readonly apiKey: string;
  readonly apiUrl: string;
  readonly previewPorts: readonly number[];
}

export type FlooFetch = (input: string, init: RequestInit) => Promise<Response>;

export type FlooProviderOptions = Pick<SandboxProviderPorts, "fetchImpl" | "labels" | "sleep">;

export class FlooApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FlooApiError";
  }
}

interface FlooTunnel {
  readonly port: number;
  readonly url: string;
  readonly token?: string | null;
}

interface FlooSandboxRecord {
  readonly id: string;
  readonly state?: string;
  readonly status?: string;
  readonly cpu?: number;
  readonly vcpus?: number;
  readonly memory_gb?: number;
  readonly memory_mb?: number;
  readonly tunnels?: readonly FlooTunnel[];
}

interface FlooCommandRecord {
  readonly id: string;
  readonly status?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly output?: string;
  readonly exit_code?: number | null;
  readonly exitCode?: number | null;
}

const HOME_DIR = "/root";
const WORK_DIR = "/root/work";
const DEFAULT_COMMAND_TIMEOUT_SECONDS = 600;
const PTY_POLL_MS = 50;
const TERMINAL_COMMAND_STATES = new Set(["completed", "failed", "killed", "timed_out"]);

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** Floo state names mapped to the provider-neutral lifecycle. */
export function flooSandboxState(state: string): string {
  if (["ready", "running", "attached"].includes(state)) return "started";
  if (["stopped", "suspended", "archived"].includes(state)) return "archived";
  if (["failed", "error"].includes(state)) return "error";
  return "pending";
}

export function composeFlooCommand(
  command: string,
  cwd?: string,
  env?: Record<string, string>,
): string {
  const exports = Object.entries(env ?? {})
    .map(([key, value]) => `export ${key}=${shellQuote(value)};`)
    .join(" ");
  const enter = cwd ? `cd ${shellQuote(cwd)} && ` : "";
  return `${exports}${exports ? " " : ""}${enter}(${command})`;
}

export function flooPreviewAuthHeaders(token: string): Record<string, string> {
  return token ? { "x-floo-tunnel-token": token } : {};
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sandboxRecord(payload: Record<string, unknown>): FlooSandboxRecord {
  return ((payload.sandbox && typeof payload.sandbox === "object")
    ? payload.sandbox
    : payload) as unknown as FlooSandboxRecord;
}

function commandRecord(payload: Record<string, unknown>): FlooCommandRecord {
  return ((payload.command && typeof payload.command === "object")
    ? payload.command
    : payload) as unknown as FlooCommandRecord;
}

class FlooApi {
  constructor(
    private readonly config: FlooApiConfig,
    private readonly fetchImpl: FlooFetch,
    readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async request<T extends Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.config.apiUrl}/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let payload: Record<string, unknown> = {};
    if (text) {
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (!response.ok) {
          throw new FlooApiError(response.status, `http_${response.status}`, `Floo API ${method} ${path} failed (${response.status})`);
        }
        throw new FlooApiError(502, "invalid_json", `Floo API ${method} ${path} returned invalid JSON`);
      }
    }
    if (!response.ok) {
      const code = typeof payload.code === "string" ? payload.code : `http_${response.status}`;
      const message = typeof payload.message === "string"
        ? payload.message
        : `Floo API ${method} ${path} failed (${response.status})`;
      throw new FlooApiError(response.status, code, message);
    }
    return payload as T;
  }

  async sandbox(id: string): Promise<FlooSandboxRecord> {
    return sandboxRecord(await this.request("GET", `/sandboxes/${encodeURIComponent(id)}`));
  }

  async command(
    sandboxId: string,
    command: string,
    timeoutSeconds: number,
    runAsync = false,
    pty?: { cols: number; rows: number },
  ): Promise<FlooCommandRecord> {
    const payload = await this.request(
      "POST",
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands`,
      {
        command,
        timeout_seconds: Math.max(1, Math.round(timeoutSeconds)),
        async: runAsync,
        ...(pty ? { pty } : {}),
      },
    );
    return commandRecord(payload);
  }

  async commandStatus(sandboxId: string, commandId: string): Promise<FlooCommandRecord> {
    return commandRecord(await this.request(
      "GET",
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}`,
    ));
  }

  async commandLogs(sandboxId: string, commandId: string): Promise<{ stdout: string; stderr: string }> {
    const payload = await this.request<{ stdout?: string; stderr?: string; output?: string }>(
      "GET",
      `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}/logs`,
    );
    return {
      stdout: payload.stdout ?? payload.output ?? "",
      stderr: payload.stderr ?? "",
    };
  }
}

interface FlooSessionStore {
  readonly sessions: Map<string, Set<string>>;
}

function commandExitCode(command: FlooCommandRecord): number | undefined {
  const value = command.exit_code ?? command.exitCode;
  return typeof value === "number" ? value : undefined;
}

class FlooPty implements SandboxPtyHandle {
  private readonly termination = Promise.withResolvers<{ exitCode?: number; error?: string }>();
  private connected = true;
  private stopped = false;
  private readonly polling: Promise<void>;

  constructor(
    private readonly api: FlooApi,
    private readonly sandboxId: string,
    private readonly commandId: string,
    private readonly onData: (data: Uint8Array) => void | Promise<void>,
  ) {
    this.polling = this.poll();
  }

  private async poll(): Promise<void> {
    let stdoutOffset = 0;
    let stderrOffset = 0;
    try {
      while (!this.stopped) {
        const [status, logs] = await Promise.all([
          this.api.commandStatus(this.sandboxId, this.commandId),
          this.api.commandLogs(this.sandboxId, this.commandId),
        ]);
        const stdout = logs.stdout.slice(stdoutOffset);
        const stderr = logs.stderr.slice(stderrOffset);
        if (stdout || stderr) {
          await this.onData(Buffer.from(`${stdout}${stderr}`));
          stdoutOffset = logs.stdout.length;
          stderrOffset = logs.stderr.length;
        }
        if (TERMINAL_COMMAND_STATES.has(status.status ?? "")) {
          this.stopped = true;
          this.termination.resolve({ exitCode: commandExitCode(status) });
          return;
        }
        await this.api.sleep(PTY_POLL_MS);
      }
    } catch (error) {
      this.stopped = true;
      this.termination.resolve({ error: error instanceof Error ? error.message : "Floo terminal failed" });
    }
  }

  async waitForConnection(): Promise<void> {
    if (!this.connected) throw new Error("Floo terminal is disconnected");
  }

  waitForTermination(): Promise<{ exitCode?: number; error?: string }> {
    return this.termination.promise;
  }

  async sendInput(data: string | Uint8Array): Promise<void> {
    await this.api.request(
      "POST",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/commands/${encodeURIComponent(this.commandId)}/input`,
      { data: Buffer.from(data).toString("base64"), encoding: "base64" },
    );
  }

  resize(cols: number, rows: number): Promise<Record<string, unknown>> {
    return this.api.request(
      "POST",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/commands/${encodeURIComponent(this.commandId)}/resize`,
      { cols, rows },
    );
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    if (!this.stopped) {
      this.stopped = true;
      this.termination.resolve({});
    }
  }

  async kill(): Promise<Record<string, unknown>> {
    this.connected = false;
    const result = await this.api.request(
      "DELETE",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/commands/${encodeURIComponent(this.commandId)}`,
    );
    await this.polling;
    return result;
  }
}

class FlooProcess implements SandboxProcess {
  constructor(
    private readonly api: FlooApi,
    private readonly sandboxId: string,
    private readonly store: FlooSessionStore,
  ) {}

  private sessionKey(sessionId: string): string {
    return `${this.sandboxId}:${sessionId}`;
  }

  async executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeoutSeconds = DEFAULT_COMMAND_TIMEOUT_SECONDS,
  ): Promise<SandboxExecuteResult> {
    const result = await this.api.command(
      this.sandboxId,
      composeFlooCommand(command, cwd, env),
      timeoutSeconds,
    );
    const stdout = result.stdout ?? result.output ?? "";
    return {
      exitCode: commandExitCode(result),
      result: `${stdout}${result.stderr ?? ""}`,
    };
  }

  async createSession(sessionId: string): Promise<void> {
    const key = this.sessionKey(sessionId);
    if (!this.store.sessions.has(key)) this.store.sessions.set(key, new Set());
  }

  async deleteSession(sessionId: string): Promise<void> {
    const key = this.sessionKey(sessionId);
    const commands = this.store.sessions.get(key) ?? new Set();
    await Promise.all([...commands].map((commandId) => this.api.request(
      "DELETE",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/commands/${encodeURIComponent(commandId)}`,
    ).catch(() => ({}))));
    this.store.sessions.delete(key);
  }

  async getSession(sessionId: string): Promise<SandboxSession> {
    const ids = [...(this.store.sessions.get(this.sessionKey(sessionId)) ?? [])];
    const commands = await Promise.all(ids.map(async (id) => {
      const command = await this.api.commandStatus(this.sandboxId, id);
      const exitCode = commandExitCode(command);
      return exitCode === undefined ? { id } : { id, exitCode };
    }));
    return { sessionId, commands };
  }

  async getSessionCommand(sessionId: string, commandId: string): Promise<{ id: string; exitCode?: number }> {
    if (!this.store.sessions.get(this.sessionKey(sessionId))?.has(commandId)) return { id: commandId };
    const command = await this.api.commandStatus(this.sandboxId, commandId);
    const exitCode = commandExitCode(command);
    return exitCode === undefined ? { id: commandId } : { id: commandId, exitCode };
  }

  async executeSessionCommand(
    sessionId: string,
    request: { command: string; runAsync?: boolean },
    timeoutSeconds = DEFAULT_COMMAND_TIMEOUT_SECONDS,
  ): Promise<{ cmdId: string; output?: string; stdout?: string; stderr?: string; exitCode?: number }> {
    await this.createSession(sessionId);
    const result = await this.api.command(
      this.sandboxId,
      request.command,
      timeoutSeconds,
      request.runAsync === true,
    );
    this.store.sessions.get(this.sessionKey(sessionId))!.add(result.id);
    const stdout = result.stdout ?? result.output ?? "";
    return {
      cmdId: result.id,
      output: `${stdout}${result.stderr ?? ""}`,
      stdout,
      stderr: result.stderr ?? "",
      ...(commandExitCode(result) === undefined ? {} : { exitCode: commandExitCode(result) }),
    };
  }

  async getSessionCommandLogs(
    sessionId: string,
    commandId: string,
  ): Promise<{ output: string; stdout: string; stderr: string }> {
    if (!this.store.sessions.get(this.sessionKey(sessionId))?.has(commandId)) return { output: "", stdout: "", stderr: "" };
    const logs = await this.api.commandLogs(this.sandboxId, commandId);
    return { output: `${logs.stdout}${logs.stderr}`, ...logs };
  }

  async sendSessionCommandInput(sessionId: string, commandId: string, data: string): Promise<void> {
    if (!this.store.sessions.get(this.sessionKey(sessionId))?.has(commandId)) return;
    await this.api.request(
      "POST",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/commands/${encodeURIComponent(commandId)}/input`,
      { data: Buffer.from(data).toString("base64"), encoding: "base64" },
    );
  }

  async listSessions(): Promise<Array<SandboxSession & { sessionId: string }>> {
    const prefix = `${this.sandboxId}:`;
    const sessionIds = [...this.store.sessions.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
    return Promise.all(sessionIds.map(async (sessionId) => ({
      ...(await this.getSession(sessionId)), sessionId,
    })));
  }

  async createPty(options: {
    cols: number;
    rows: number;
    cwd?: string;
    envs?: Record<string, string>;
    onData: (data: Uint8Array) => void | Promise<void>;
  }): Promise<SandboxPtyHandle> {
    const shell = composeFlooCommand("exec ${SHELL:-/bin/sh} -l", options.cwd, options.envs);
    const command = await this.api.command(
      this.sandboxId,
      shell,
      86_400,
      true,
      { cols: options.cols, rows: options.rows },
    );
    return new FlooPty(this.api, this.sandboxId, command.id, options.onData);
  }
}

class FlooFileSystem implements SandboxFileSystem {
  constructor(
    private readonly api: FlooApi,
    private readonly sandboxId: string,
  ) {}

  async getFileDetails(path: string): Promise<{ size?: number }> {
    const payload = await this.api.request<{ size?: number }>(
      "GET",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/files/metadata?path=${encodeURIComponent(path)}`,
    );
    return typeof payload.size === "number" ? { size: payload.size } : {};
  }

  async downloadFile(path: string): Promise<Buffer> {
    const payload = await this.api.request<{ content?: string; encoding?: string }>(
      "GET",
      `/sandboxes/${encodeURIComponent(this.sandboxId)}/files?path=${encodeURIComponent(path)}`,
    );
    return Buffer.from(payload.content ?? "", payload.encoding === "utf8" ? "utf8" : "base64");
  }

  async uploadFile(file: Buffer, remotePath: string): Promise<void> {
    await this.api.request("PUT", `/sandboxes/${encodeURIComponent(this.sandboxId)}/files`, {
      path: remotePath,
      content: file.toString("base64"),
      encoding: "base64",
    });
  }
}

class FlooSandboxHandle implements SandboxHandle {
  readonly id: string;
  readonly providerKind = "floo" as const;
  readonly cpu: number;
  readonly memory: number;
  state: string;
  labels: Record<string, string>;
  readonly process: SandboxProcess;
  readonly fs: SandboxFileSystem;
  private tunnels: readonly FlooTunnel[];

  constructor(
    private readonly api: FlooApi,
    private readonly labelStore: SandboxLabelStore,
    private readonly store: FlooSessionStore,
    record: FlooSandboxRecord,
    labels: Record<string, string>,
  ) {
    this.id = record.id;
    this.cpu = record.cpu ?? record.vcpus ?? 4;
    this.memory = record.memory_gb ?? (record.memory_mb === undefined ? 4 : record.memory_mb / 1024);
    this.state = flooSandboxState(record.state ?? record.status ?? "pending");
    this.labels = labels;
    this.tunnels = record.tunnels ?? [];
    this.process = new FlooProcess(api, record.id, store);
    this.fs = new FlooFileSystem(api, record.id);
  }

  async start(): Promise<void> {
    if (this.state === "archived") {
      await this.api.request("POST", `/sandboxes/${encodeURIComponent(this.id)}/start`);
    }
    const record = await this.api.sandbox(this.id);
    this.state = flooSandboxState(record.state ?? record.status ?? "pending");
    this.tunnels = record.tunnels ?? this.tunnels;
  }

  async delete(): Promise<void> {
    await this.api.request("DELETE", `/sandboxes/${encodeURIComponent(this.id)}`);
    await this.labelStore.remove(this.id).catch(() => {});
    this.state = "deleted";
  }

  async getPreviewLink(port: number): Promise<SandboxPreviewLink> {
    const tunnel = this.tunnels.find((candidate) => candidate.port === port);
    if (!tunnel) {
      throw new Error(`Floo preview port ${port} was not declared when sandbox ${this.id} was created`);
    }
    const token = tunnel.token?.trim() ?? "";
    return {
      url: tunnel.url.replace(/\/+$/, ""),
      ...(token ? { token, headers: flooPreviewAuthHeaders(token) } : {}),
    };
  }
}

class FlooProvider implements SandboxProvider {
  private readonly api: FlooApi;
  private readonly labels: SandboxLabelStore;
  private readonly sessions: FlooSessionStore = { sessions: new Map() };
  private readonly config: FlooApiConfig;
  readonly connectionFingerprint: string;

  constructor(config: FlooApiConfig, options: FlooProviderOptions) {
    this.config = Object.freeze({ ...config, previewPorts: [...config.previewPorts] });
    this.connectionFingerprint = createHash("sha256").update(JSON.stringify([
      "floo",
      this.config.apiUrl,
      this.config.previewPorts,
      this.config.apiKey,
    ])).digest("hex");
    this.api = new FlooApi(
      this.config,
      options.fetchImpl ?? ((input, init) => fetch(input, init)),
      options.sleep ?? defaultSleep,
    );
    this.labels = options.labels ?? memorySandboxLabelStore();
  }

  async create(options: SandboxCreateOptions = {}): Promise<SandboxHandle> {
    const payload = await this.api.request("POST", "/sandboxes", {
      ...(options.snapshot?.trim() ? { image_id: options.snapshot.trim() } : {}),
      ...(options.envVars && Object.keys(options.envVars).length > 0 ? { env: options.envVars } : {}),
      resources: { cpu: 4, memory_mb: 4096 },
      tunnels: this.config.previewPorts.map((port) => ({ port, visibility: "private" })),
      ...(options.autoStopInterval && options.autoStopInterval > 0
        ? { idle_timeout_seconds: Math.round(options.autoStopInterval * 60) }
        : {}),
      ...(options.autoDeleteInterval && options.autoDeleteInterval > 0
        ? { expires_in_seconds: Math.round(options.autoDeleteInterval * 60) }
        : {}),
    });
    const record = sandboxRecord(payload);
    if (!record.id) throw new FlooApiError(502, "sandbox_id_missing", "Floo did not return a sandbox id");
    const labels = options.labels ?? {};
    await this.labels.write(record.id, labels);
    return new FlooSandboxHandle(this.api, this.labels, this.sessions, record, labels);
  }

  async get(sandboxId: string): Promise<SandboxHandle> {
    let record: FlooSandboxRecord;
    try {
      record = await this.api.sandbox(sandboxId);
    } catch (error) {
      if (error instanceof FlooApiError && error.status === 404) throw new SandboxNotFoundError(error);
      throw error;
    }
    if (record.id !== sandboxId) throw new FlooApiError(502, "sandbox_identity_mismatch", "Floo returned a different sandbox id");
    const labels = (await this.labels.read([record.id])).get(record.id) ?? {};
    return new FlooSandboxHandle(this.api, this.labels, this.sessions, record, labels);
  }

  async *list(): AsyncIterable<SandboxHandle> {
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const payload: { sandboxes?: FlooSandboxRecord[]; next_cursor?: string | null } = await this.api.request<{
        sandboxes?: FlooSandboxRecord[];
        next_cursor?: string | null;
      }>("GET", `/sandboxes${query}`);
      const records: FlooSandboxRecord[] = payload.sandboxes ?? [];
      const labels = await this.labels.read(records.map((record) => record.id));
      for (const record of records) {
        yield new FlooSandboxHandle(this.api, this.labels, this.sessions, record, labels.get(record.id) ?? {});
      }
      cursor = payload.next_cursor ?? null;
    } while (cursor);
  }

  async inventory(): Promise<SandboxInventory> {
    let activeSandboxes = 0;
    let pausedSandboxes = 0;
    for await (const sandbox of this.list()) {
      if (sandbox.state === "started") activeSandboxes += 1;
      if (sandbox.state === "archived") pausedSandboxes += 1;
    }
    return { activeSandboxes, pausedSandboxes };
  }
}

export function flooSandboxProvider(
  config: FlooApiConfig,
  options: FlooProviderOptions = {},
): SandboxProvider {
  return new FlooProvider(config, options);
}
