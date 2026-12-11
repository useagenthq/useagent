import { createHash } from "node:crypto";
import type {
  SandboxCreateOptions,
  SandboxEnv,
  SandboxExecuteResult,
  SandboxFileSystem,
  SandboxHandle,
  SandboxLabelStore,
  SandboxPreviewLink,
  SandboxProcess,
  SandboxProvider,
  SandboxProviderPlugin,
  SandboxProviderPorts,
  SandboxPtyHandle,
  SandboxSession,
} from "@useagent/sandbox-contract";
import {
  SandboxCredentialError,
  SandboxNotFoundError,
  memorySandboxLabelStore,
  sandboxCredentialStatus,
  type SandboxCredentialCode,
} from "@useagent/sandbox-contract";

/**
 * Floo behind the sandbox provider contract, over the sandbox API the
 * published Python SDK (`floo-sandbox`) speaks: one HTTPS POST per call to
 * `/v1/sandbox/<call>`, a JSON line of arguments followed by the bytes the
 * call carries, the answer in the same shape, and the wire version in the
 * `Floo-Sandbox-Wire` header. A Floo sandbox's files live in a workspace and
 * a micro-VM attaches while a command runs, so there is no machine to boot
 * or wait for: create returns an id and the first command attaches one.
 *
 * What Floo does not have, and how this provider handles it:
 * - named templates: a template is a snapshot image id (`im-...`), so the
 *   optional template lifecycle methods are omitted
 * - preview ports after create: tunnels are declared at create (eight at
 *   most), so the ports UseAgent previews on plus the common development
 *   ports are declared up front and any other port fails clearly
 * - persistent process sessions: each command is its own process, so
 *   session commands are tracked in this process
 */

export const FLOO_API_URL = "https://api.getfloo.com";
export const FLOO_SANDBOX_SIZES = ["small", "medium", "large"] as const;
export type FlooSandboxSize = (typeof FLOO_SANDBOX_SIZES)[number];
/** Ports declared as tunnels at create: UseAgent's own preview ports first. */
export const FLOO_PREVIEW_PORTS = [37733, 37734, 37737, 19222, 3000, 5173, 8000, 8080] as const;

const WIRE_VERSION = "1";
const HOME_DIR = "/root";
const WORK_DIR = "/root/work";
// Floo's default image (Debian slim with Python), as its SDK describes it.
const DEFAULT_DOCKERFILE = [
  "FROM python:3.13-slim-trixie",
  "RUN apt-get update",
  "RUN apt-get install -y gcc gfortran build-essential",
  "RUN pip install --upgrade pip wheel uv",
  "RUN echo 'debconf debconf/frontend select Noninteractive' | debconf-set-selections",
  "",
].join("\n");
const SIZES: Record<FlooSandboxSize, { cpu: number; memoryGib: number; cpuPair: [number, number]; memoryPair: [number, number] }> = {
  small: { cpu: 1, memoryGib: 0.5, cpuPair: [0.25, 1], memoryPair: [512, 512] },
  medium: { cpu: 2, memoryGib: 2, cpuPair: [0.5, 2], memoryPair: [2048, 2048] },
  large: { cpu: 4, memoryGib: 4, cpuPair: [1, 4], memoryPair: [4096, 4096] },
};
const OUTPUT_WAIT_SECONDS = 20;
const IMAGE_WAIT_SECONDS = 20;

export interface FlooApiConfig {
  readonly apiKey: string;
  readonly apiUrl: string;
  readonly orgId?: string;
  readonly appName: string;
  readonly size: FlooSandboxSize;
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

export function flooApiConfig(apiKey: string, env: SandboxEnv): FlooApiConfig {
  const size = env.FLOO_SANDBOX_SIZE?.trim().toLowerCase() || "large";
  if (!(FLOO_SANDBOX_SIZES as readonly string[]).includes(size)) {
    throw new Error(`FLOO_SANDBOX_SIZE must be one of ${FLOO_SANDBOX_SIZES.join(", ")}`);
  }
  const orgId = env.FLOO_ORG_ID?.trim();
  return {
    apiKey,
    apiUrl: env.FLOO_API_URL?.trim().replace(/\/+$/, "") || FLOO_API_URL,
    ...(orgId ? { orgId } : {}),
    appName: env.FLOO_SANDBOX_APP?.trim() || "useagent",
    size: size as FlooSandboxSize,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Answer {
  readonly fields: Record<string, unknown>;
  readonly payload: Buffer;
}

class FlooApi {
  constructor(
    private readonly config: FlooApiConfig,
    private readonly fetchImpl: FlooFetch,
    readonly sleep: (ms: number) => Promise<void>,
  ) {}

  /** One sandbox API call: a JSON line of arguments, then the payload bytes. */
  async call(name: string, args: Record<string, unknown> = {}, payload: Buffer = Buffer.alloc(0)): Promise<Answer> {
    const body = Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`, "utf8"), payload]);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.apiUrl}/v1/sandbox/${name}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/octet-stream",
          "Floo-Sandbox-Wire": WIRE_VERSION,
          ...(this.config.orgId ? { "X-Floo-Org-Id": this.config.orgId } : {}),
        },
        body: new Uint8Array(body),
      });
    } catch (error) {
      throw new FlooApiError(503, "unreachable", `Floo could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) {
      throw new FlooApiError(response.status, `http_${response.status}`, `Floo answered ${response.status} for ${name}: ${bytes.toString("utf8").slice(0, 300)}`);
    }
    const newline = bytes.indexOf(10);
    if (newline < 0) throw new FlooApiError(502, "bad_answer", `Floo's answer to ${name} made no sense`);
    let fields: Record<string, unknown>;
    try {
      fields = JSON.parse(bytes.subarray(0, newline).toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new FlooApiError(502, "bad_answer", `Floo's answer to ${name} made no sense`);
    }
    const failure = fields.error as { raised?: unknown; message?: unknown } | undefined;
    if (failure && typeof failure === "object") {
      const raised = typeof failure.raised === "string" ? failure.raised : "Error";
      const message = typeof failure.message === "string" ? failure.message : raised;
      throw new FlooApiError(raised === "NotFoundError" ? 404 : 400, raised, message);
    }
    return { fields, payload: bytes.subarray(newline + 1) };
  }
}

interface CommandState {
  readonly processId: string;
  stdout: string;
  stderr: string;
  exitCode?: number;
  done: Promise<void>;
}

/** Drain a command's output chunks until it ends; chunks are [fd, size] pairs over the payload. */
async function drainCommand(
  api: FlooApi,
  sandboxId: string,
  first: Answer,
  onChunk: (fd: number, chunk: Buffer) => void,
): Promise<{ exitCode?: number; timedOut: boolean }> {
  let answer = first;
  let taken = 0;
  for (;;) {
    const chunks = Array.isArray(answer.fields.chunks) ? (answer.fields.chunks as unknown[]) : [];
    let offset = 0;
    for (const chunk of chunks) {
      if (!Array.isArray(chunk) || typeof chunk[0] !== "number" || typeof chunk[1] !== "number") {
        throw new FlooApiError(502, "bad_answer", "Floo's command output made no sense");
      }
      onChunk(chunk[0], answer.payload.subarray(offset, offset + chunk[1]));
      offset += chunk[1];
    }
    taken = (typeof answer.fields.after === "number" ? answer.fields.after : taken) + chunks.length;
    if (answer.fields.ended === true) {
      const code = answer.fields.returncode;
      return { exitCode: typeof code === "number" ? code : undefined, timedOut: answer.fields.timed_out === true };
    }
    answer = await api.call("output", {
      sandbox_id: sandboxId,
      process_id: String(first.fields.process_id),
      after: taken,
      seconds: OUTPUT_WAIT_SECONDS,
    });
  }
}

class FlooProcess implements SandboxProcess {
  private readonly sessions = new Map<string, Map<string, CommandState>>();

  constructor(
    private readonly api: FlooApi,
    private readonly sandboxId: string,
  ) {}

  private async runShell(
    command: string,
    options: { cwd?: string; env?: Record<string, string>; timeoutSeconds?: number; pty?: [number, number] },
  ): Promise<Answer> {
    return this.api.call("run", {
      sandbox_id: this.sandboxId,
      args: ["/bin/sh", "-c", command],
      workdir: options.cwd ?? null,
      env: options.env ?? {},
      timeout: options.timeoutSeconds ?? null,
      ...(options.pty ? { pty: options.pty } : {}),
    });
  }

  async executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeoutSeconds?: number,
  ): Promise<SandboxExecuteResult> {
    const started = await this.runShell(command, { cwd, env, timeoutSeconds });
    let output = "";
    const { exitCode, timedOut } = await drainCommand(this.api, this.sandboxId, started, (_fd, chunk) => {
      output += chunk.toString("utf8");
    });
    return { exitCode: timedOut ? 124 : exitCode, result: output };
  }

  async createSession(sessionId: string): Promise<void> {
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, new Map());
  }

  async deleteSession(sessionId: string): Promise<void> {
    const commands = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    for (const command of commands?.values() ?? []) {
      if (command.exitCode === undefined) {
        await this.api.call("kill", { sandbox_id: this.sandboxId, process_id: command.processId }).catch(() => {});
      }
    }
  }

  async getSession(sessionId: string): Promise<SandboxSession> {
    const commands = [...(this.sessions.get(sessionId)?.entries() ?? [])].map(([id, command]) => ({
      id,
      ...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
    }));
    return { sessionId, commands };
  }

  async executeSessionCommand(
    sessionId: string,
    request: { command: string; runAsync?: boolean; suppressInputEcho?: boolean },
    timeoutSeconds?: number,
  ): Promise<{ cmdId: string; output?: string; stdout?: string; stderr?: string; exitCode?: number }> {
    await this.createSession(sessionId);
    const started = await this.runShell(request.command, { timeoutSeconds });
    const cmdId = crypto.randomUUID();
    const state: CommandState = {
      processId: String(started.fields.process_id),
      stdout: "",
      stderr: "",
      done: Promise.resolve(),
    };
    state.done = drainCommand(this.api, this.sandboxId, started, (fd, chunk) => {
      if (fd === 2) state.stderr += chunk.toString("utf8");
      else state.stdout += chunk.toString("utf8");
    }).then(
      ({ exitCode, timedOut }) => {
        state.exitCode = timedOut ? 124 : (exitCode ?? 1);
      },
      () => {
        state.exitCode = 1;
      },
    );
    this.sessions.get(sessionId)!.set(cmdId, state);
    if (request.runAsync) return { cmdId, exitCode: 0 };
    await state.done;
    return {
      cmdId,
      output: `${state.stdout}${state.stderr}`,
      stdout: state.stdout,
      stderr: state.stderr,
      exitCode: state.exitCode,
    };
  }

  async getSessionCommandLogs(
    sessionId: string,
    commandId: string,
  ): Promise<{ output: string; stdout: string; stderr: string }> {
    const state = this.sessions.get(sessionId)?.get(commandId);
    const stdout = state?.stdout ?? "";
    const stderr = state?.stderr ?? "";
    return { output: `${stdout}${stderr}`, stdout, stderr };
  }

  async createPty(options: {
    id: string;
    cols: number;
    rows: number;
    cwd?: string;
    envs?: Record<string, string>;
    onData: (data: Uint8Array) => void | Promise<void>;
  }): Promise<SandboxPtyHandle> {
    const started = await this.api.call("run", {
      sandbox_id: this.sandboxId,
      args: ["/bin/sh", "-l"],
      workdir: options.cwd ?? WORK_DIR,
      env: { TERM: "xterm-256color", HOME: HOME_DIR, ...options.envs },
      timeout: null,
      pty: [options.rows, options.cols],
    });
    const processId = String(started.fields.process_id);
    let connected = false;
    const termination = drainCommand(this.api, this.sandboxId, started, (_fd, chunk) => {
      connected = true;
      void Promise.resolve(options.onData(new Uint8Array(chunk))).catch(() => {});
    }).then(
      ({ exitCode }) => ({ exitCode }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : "Floo terminal failed" }),
    );
    const send = (name: string, args: Record<string, unknown> = {}, payload?: Buffer): Promise<unknown> =>
      this.api.call(name, { sandbox_id: this.sandboxId, process_id: processId, ...args }, payload).catch(() => undefined);
    return {
      waitForConnection: async () => {
        // The shell is up once it prints; a quiet shell still counts after a beat.
        for (let i = 0; i < 50 && !connected; i++) await this.api.sleep(100);
      },
      waitForTermination: () => termination,
      sendInput: async (data) => {
        await send("stdin", { end: false }, Buffer.from(data as Uint8Array));
      },
      resize: (cols, rows) => send("resize_pty", { rows, columns: cols }),
      disconnect: async () => {
        await send("kill");
      },
      kill: () => send("kill"),
    };
  }
}

class FlooFileSystem implements SandboxFileSystem {
  constructor(
    private readonly api: FlooApi,
    private readonly sandboxId: string,
  ) {}

  async getFileDetails(path: string): Promise<{ size?: number }> {
    const { fields } = await this.api.call("lookup", { sandbox_id: this.sandboxId, path });
    const entry = fields.entry as { size?: unknown } | null;
    if (!entry) throw new Error(`Floo file not found: ${path}`);
    return typeof entry.size === "number" ? { size: entry.size } : {};
  }

  async downloadFile(path: string): Promise<Buffer> {
    const { payload } = await this.api.call("read", { sandbox_id: this.sandboxId, path });
    return Buffer.from(payload);
  }

  async uploadFile(file: Buffer, remotePath: string): Promise<void> {
    await this.api.call("write", { sandbox_id: this.sandboxId, path: remotePath, mode: null }, file);
  }
}

class FlooSandboxHandle implements SandboxHandle {
  readonly providerKind = "floo" as const;
  readonly cpu: number;
  readonly memory: number;
  state: string;
  labels: Record<string, string>;
  readonly process: SandboxProcess;
  readonly fs: SandboxFileSystem;

  constructor(
    private readonly api: FlooApi,
    private readonly labelStore: SandboxLabelStore,
    readonly id: string,
    size: FlooSandboxSize,
    state: string,
    labels: Record<string, string>,
  ) {
    this.cpu = SIZES[size].cpu;
    this.memory = SIZES[size].memoryGib;
    this.state = state;
    this.labels = labels;
    this.process = new FlooProcess(api, id);
    this.fs = new FlooFileSystem(api, id);
  }

  async start(): Promise<void> {
    const { fields } = await this.api.call("wait", { sandbox_id: this.id, seconds: 0 });
    this.state = fields.exit_code === null || fields.exit_code === undefined ? "started" : "stopped";
  }

  async delete(): Promise<void> {
    await this.api.call("terminate", { sandbox_id: this.id }).catch((error: unknown) => {
      if (!(error instanceof FlooApiError && error.status === 404)) throw error;
    });
    await this.labelStore.remove(this.id).catch(() => {});
    this.state = "deleted";
  }

  async getPreviewLink(port: number): Promise<SandboxPreviewLink> {
    if (!(FLOO_PREVIEW_PORTS as readonly number[]).includes(port)) {
      throw new Error(
        `Floo preview tunnels are declared at create; port ${port} is not one of ${FLOO_PREVIEW_PORTS.join(", ")}`,
      );
    }
    const { fields } = await this.api.call("tunnels", { sandbox_id: this.id });
    const tunnels = fields.tunnels as Record<string, { host?: unknown; port?: unknown }> | undefined;
    const tunnel = tunnels?.[String(port)];
    if (!tunnel || typeof tunnel.host !== "string") {
      throw new FlooApiError(502, "tunnel_missing", `Floo returned no tunnel for port ${port}`);
    }
    const suffix = tunnel.port === 443 || tunnel.port === undefined ? "" : `:${String(tunnel.port)}`;
    return { url: `https://${tunnel.host}${suffix}` };
  }
}

class FlooProvider implements SandboxProvider {
  private readonly api: FlooApi;
  private readonly labels: SandboxLabelStore;
  readonly connectionFingerprint: string;

  constructor(
    private readonly config: FlooApiConfig,
    options: FlooProviderOptions,
  ) {
    this.connectionFingerprint = createHash("sha256")
      .update(JSON.stringify(["floo", config.apiUrl, config.orgId ?? null, config.appName, config.apiKey]))
      .digest("hex");
    this.api = new FlooApi(config, options.fetchImpl ?? ((input, init) => fetch(input, init)), options.sleep ?? defaultSleep);
    this.labels = options.labels ?? memorySandboxLabelStore();
  }

  async create(options: SandboxCreateOptions = {}): Promise<SandboxHandle> {
    const { fields: app } = await this.api.call("app", { name: this.config.appName, create_if_missing: true });
    const snapshot = options.snapshot?.trim();
    const image: Record<string, unknown> = {};
    if (snapshot) {
      if (!snapshot.startsWith("im-")) {
        throw new Error(`Floo template must be a snapshot image id (im-...), got: ${snapshot}`);
      }
      image.image_id = snapshot;
    } else {
      image.dockerfile = DEFAULT_DOCKERFILE;
      // The first create on an image builds it; ask until it is built.
      for (;;) {
        const { fields } = await this.api.call("image", { dockerfile: DEFAULT_DOCKERFILE, seconds: IMAGE_WAIT_SECONDS });
        if (fields.built === true) break;
      }
    }
    const size = SIZES[this.config.size];
    const timeout =
      options.autoDeleteInterval && options.autoDeleteInterval > 0
        ? Math.round(options.autoDeleteInterval * 60)
        : 3 * 24 * 3600;
    const { fields } = await this.api.call("create", {
      app_id: String(app.app_id),
      timeout,
      ...image,
      ...(options.envVars && Object.keys(options.envVars).length > 0 ? { env: options.envVars } : {}),
      ports: [...FLOO_PREVIEW_PORTS],
      cpu: size.cpuPair,
      memory: size.memoryPair,
    });
    const id = String(fields.sandbox_id);
    const labels = options.labels ?? {};
    try {
      // Labels are the trust anchor: recorded before anything can run.
      await this.labels.write(id, labels);
      if (Object.keys(labels).length > 0) {
        await this.api.call("set_tags", { sandbox_id: id, tags: labels });
      }
    } catch (error) {
      await this.api.call("terminate", { sandbox_id: id }).catch(() => {});
      await this.labels.remove(id).catch(() => {});
      throw error;
    }
    return new FlooSandboxHandle(this.api, this.labels, id, this.config.size, "started", labels);
  }

  async get(sandboxId: string): Promise<SandboxHandle> {
    try {
      await this.api.call("session", { sandbox_id: sandboxId });
    } catch (error) {
      if (error instanceof FlooApiError && error.status === 404) throw new SandboxNotFoundError(error);
      throw error;
    }
    const { fields } = await this.api.call("wait", { sandbox_id: sandboxId, seconds: 0 });
    const labels = (await this.labels.read([sandboxId])).get(sandboxId) ?? {};
    const state = fields.exit_code === null || fields.exit_code === undefined ? "started" : "stopped";
    return new FlooSandboxHandle(this.api, this.labels, sandboxId, this.config.size, state, labels);
  }

  async *list(): AsyncIterable<SandboxHandle> {
    const { fields } = await this.api.call("list", { tags: {} });
    const ids = Array.isArray(fields.sandboxes) ? (fields.sandboxes as unknown[]).map(String) : [];
    const labels = await this.labels.read(ids);
    for (const id of ids) {
      yield new FlooSandboxHandle(this.api, this.labels, id, this.config.size, "started", labels.get(id) ?? {});
    }
  }
}

export function flooSandboxProvider(config: FlooApiConfig, options: FlooProviderOptions = {}): SandboxProvider {
  return new FlooProvider(config, options);
}

function credentialCode(status: number): SandboxCredentialCode {
  if (status === 401) return "authentication_failed";
  if (status === 403) return "forbidden";
  if (status === 404) return "snapshot_not_found";
  if (status === 429) return "rate_limited";
  return "provider_unavailable";
}

/** Prove a Floo key works by listing sandboxes; never creates one. */
export async function validateFlooConnection(
  input: { readonly apiKey: string; readonly snapshotName?: string },
  deps: { readonly fetchImpl?: FlooFetch; readonly apiUrl?: string; readonly orgId?: string } = {},
): Promise<void> {
  const snapshot = input.snapshotName?.trim();
  if (snapshot && !snapshot.startsWith("im-")) {
    throw new SandboxCredentialError("snapshot_not_found", sandboxCredentialStatus("snapshot_not_found"));
  }
  const api = new FlooApi(
    {
      apiKey: input.apiKey,
      apiUrl: (deps.apiUrl ?? FLOO_API_URL).replace(/\/+$/, ""),
      ...(deps.orgId ? { orgId: deps.orgId } : {}),
      appName: "useagent",
      size: "large",
    },
    deps.fetchImpl ?? ((input2, init) => fetch(input2, init)),
    defaultSleep,
  );
  try {
    await api.call("list", { tags: {} });
  } catch (error) {
    const code = credentialCode(error instanceof FlooApiError ? error.status : 503);
    throw new SandboxCredentialError(code, sandboxCredentialStatus(code));
  }
}

/** Everything the control plane needs to run work on Floo. */
export const flooPlugin: SandboxProviderPlugin<FlooApiConfig> = {
  kind: "floo",
  label: "Floo",
  credentialEnv: "FLOO_API_KEY",
  credentialRequired: true,
  templateEnv: "FLOO_SNAPSHOT",
  baseImageResources: { cpu: 4, memory: 4 },
  home: HOME_DIR,
  runsAsRoot: true,
  runtime: { home: HOME_DIR, workdir: WORK_DIR },
  previewAuthHeaders() {
    // A Floo tunnel is a public HTTPS name; no token travels with it.
    return {};
  },
  configFromEnv: flooApiConfig,
  template(env) {
    return env.FLOO_SNAPSHOT?.trim() ?? "";
  },
  createProvider(config, ports: SandboxProviderPorts = {}) {
    return flooSandboxProvider(config, ports);
  },
  validateCredential(input, ports = {}) {
    return validateFlooConnection(input, { fetchImpl: ports.fetchImpl });
  },
  previewHostProblem(url) {
    if (url.protocol !== "https:") return "Floo preview must use HTTPS";
    const hostname = url.hostname.toLowerCase();
    if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
      return "Floo preview host is unavailable";
    }
    return null;
  },
};
