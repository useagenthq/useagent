// The one outbound connection: WebSocket to the control plane, hello and
// welcome, heartbeats, reconnect with backoff. Every RPC and stream the plane
// sends is handed to the service. Nothing ever connects inward.

import {
  CLOSE_RUNNER_TOO_OLD,
  CLOSE_TOKEN_REJECTED,
  type HelloFrame,
  type ImageRef,
  Mux,
  type MuxStream,
  PROTOCOL_VERSION,
  type RunnerBackendKind,
  type RunnerCapacity,
  type WelcomeFrame,
  RpcError,
  StreamRefusedError,
} from "@useagent/runner-protocol";

export const LINK_PATH = "/api/internal/runners/link";
/** The oldest control plane protocol this runner can talk to. */
export const MIN_PLANE_PROTOCOL = 1;

/** Close codes the plane uses to end a link for good; the runner does not retry them. */
export { CLOSE_RUNNER_TOO_OLD, CLOSE_TOKEN_REJECTED };

export type LinkStop =
  | { readonly reason: "token_rejected"; readonly detail: string }
  | { readonly reason: "runner_too_old"; readonly detail: string }
  | { readonly reason: "plane_too_old"; readonly detail: string }
  | { readonly reason: "stopped"; readonly detail: string };

export interface LinkOptions {
  readonly planeUrl: string;
  readonly token: string;
  readonly runnerId: string;
  readonly version: string;
  readonly backend: RunnerBackendKind;
  readonly platform: string;
  readonly capacity: () => RunnerCapacity;
  readonly logins: () => readonly string[];
  readonly imageDigest: () => string | null;
  readonly rpc: (method: string, params: unknown) => Promise<unknown>;
  readonly stream: (target: unknown, stream: MuxStream) => Promise<void> | void;
  /** The plane's answer to hello; the runner pulls the image it names before reporting online. */
  /** Make the welcomed image ready; the signal fires when the runner is stopping. */
  readonly onWelcome: (frame: WelcomeFrame, signal: AbortSignal) => Promise<void> | void;
  readonly onState: (state: "connecting" | "online" | "offline", detail: string) => void;
  readonly connect?: (url: string, headers: Record<string, string>) => WebSocket;
  readonly backoff?: { readonly initialMs: number; readonly maxMs: number };
  readonly sleep?: (ms: number) => Promise<void>;
}

export function linkUrl(planeUrl: string): string {
  const url = new URL(LINK_PATH, planeUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

export function helloFrame(options: LinkOptions): HelloFrame {
  return {
    t: "hello",
    runnerId: options.runnerId,
    version: options.version,
    protocol: PROTOCOL_VERSION,
    backend: options.backend,
    platform: options.platform,
    capacity: options.capacity(),
    logins: options.logins(),
    imageDigest: options.imageDigest(),
  };
}

export class LinkClient {
  private stopped: LinkStop | null = null;
  private socket: WebSocket | null = null;
  private mux: Mux | null = null;
  private online = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private wake: (() => void) | null = null;
  image: ImageRef | null = null;
  /** Every welcome still making its image ready, so a stop can wait for their cleanup. */
  private readonly settling = new Set<Promise<void>>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: LinkOptions) {}

  /** Runs until the plane ends the link for good or stop() is called. */
  async run(): Promise<LinkStop> {
    try {
      return await this.loop();
    } finally {
      // Welcomes still making the image ready (a dropped link's pull can outlive its
      // successor's) finish their cleanup (logins, temp config) before the process is
      // allowed to go; stop() has already aborted their pulls.
      while (this.settling.size) await Promise.all(this.settling);
    }
  }

  private async loop(): Promise<LinkStop> {
    const backoff = this.options.backoff ?? { initialMs: 1000, maxMs: 30_000 };
    const sleep = this.options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let delay = backoff.initialMs;
    while (!this.stopped) {
      this.options.onState("connecting", this.options.planeUrl);
      const startedAt = Date.now();
      const outcome = await this.connectOnce();
      if (this.stopped) break;
      if (outcome) return outcome;
      // A link that held for a while earns a fresh backoff.
      if (Date.now() - startedAt > 60_000) delay = backoff.initialMs;
      this.options.onState("offline", `reconnecting in ${Math.round(delay / 1000)} s`);
      await Promise.race([sleep(delay), new Promise<void>((resolve) => { this.wake = resolve; })]);
      this.wake = null;
      delay = Math.min(backoff.maxMs, Math.round(delay * 2 * (0.75 + Math.random() * 0.5)));
    }
    return this.stopped ?? { reason: "stopped", detail: "stopped" };
  }

  stop(detail = "stopped"): void {
    if (!this.stopped) this.stopped = { reason: "stopped", detail };
    this.stopping.abort();
    this.teardown();
    this.wake?.();
  }

  /** Something on this runner for the plane's record (an image pull's progress); dropped while no link is up. */
  event(kind: string, detail: unknown, sandboxId: string | null = null): void {
    this.mux?.send({ t: "event", sandboxId, kind, detail });
  }

  /** One connection's life. Resolves null to reconnect, or with the final reason. */
  private connectOnce(): Promise<LinkStop | null> {
    const { promise, resolve } = Promise.withResolvers<LinkStop | null>();
    let settled = false;
    const finish = (value: LinkStop | null) => {
      if (settled) return;
      settled = true;
      this.teardown();
      resolve(value);
    };
    let socket: WebSocket;
    try {
      const connect = this.options.connect ?? ((url, headers) => new WebSocket(url, { headers } as unknown as string[]));
      socket = connect(linkUrl(this.options.planeUrl), { authorization: `Bearer ${this.options.token}` });
    } catch (error) {
      this.options.onState("offline", error instanceof Error ? error.message : String(error));
      return Promise.resolve(null);
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    const mux = new Mux(
      "runner",
      {
        send: (message) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(message);
        },
      },
      {
        // Nothing is served until the plane welcomed this link and the image is ready.
        onRpc: (method, params) => {
          if (!this.online) throw new RpcError("unavailable", "the runner is not online on this link yet");
          return this.options.rpc(method, params);
        },
        onStreamOpen: (target, stream) => {
          if (!this.online) throw new StreamRefusedError("unavailable", "the runner is not online on this link yet");
          return this.options.stream(target, stream);
        },
        onWelcome: (frame) => {
          const settling = this.welcomed(frame, mux)
            .then((stop) => { if (stop) finish(stop); }, () => undefined)
            .finally(() => this.settling.delete(settling));
          this.settling.add(settling);
        },
      },
    );
    this.mux = mux;
    socket.onopen = () => {
      mux.send(helloFrame(this.options));
    };
    socket.onmessage = (event) => {
      mux.receive(event.data as string | ArrayBuffer);
    };
    socket.onerror = () => {
      /* onclose follows with the code */
    };
    socket.onclose = (event) => {
      mux.close(`link closed (${event.code})`);
      if (event.code === CLOSE_TOKEN_REJECTED) {
        finish({ reason: "token_rejected", detail: event.reason || "the control plane rejected the runner token" });
      } else if (event.code === CLOSE_RUNNER_TOO_OLD) {
        finish({ reason: "runner_too_old", detail: event.reason || "the control plane needs a newer runner" });
      } else {
        this.options.onState("offline", event.reason || `closed (${event.code})`);
        finish(null);
      }
    };
    return promise;
  }

  private async welcomed(frame: WelcomeFrame, mux: Mux): Promise<LinkStop | null> {
    if (frame.protocol < MIN_PLANE_PROTOCOL) {
      return { reason: "plane_too_old", detail: `the control plane speaks protocol ${frame.protocol}; this runner needs ${MIN_PLANE_PROTOCOL}` };
    }
    if (PROTOCOL_VERSION < frame.minProtocol) {
      return { reason: "runner_too_old", detail: `the control plane needs protocol ${frame.minProtocol}; this runner speaks ${PROTOCOL_VERSION}` };
    }
    this.image = frame.image;
    // Heartbeats start before the pull, not after it: the plane drops a link
    // that stays silent for a few beats, and a first pull on a slow line can
    // outlast that many times over. A beat without a digest says the machine
    // is here but not ready, and the plane offers it no work until one arrives.
    const beat = () => {
      mux.send({
        t: "heartbeat",
        capacity: this.options.capacity(),
        logins: this.options.logins(),
        imageDigest: this.options.imageDigest(),
      });
    };
    beat();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = setInterval(beat, Math.max(1, frame.heartbeatSeconds) * 1000);
    try {
      await this.options.onWelcome(frame, this.stopping.signal);
    } catch (error) {
      // The image could not be made ready; drop this link so the next attempt pulls again.
      this.options.onState("offline", error instanceof Error ? error.message : String(error));
      if (this.mux === mux) this.socket?.close(1000, "image not ready");
      return null;
    }
    if (this.mux !== mux) return null;
    this.online = true;
    this.options.onState("online", this.options.planeUrl);
    beat();
    return null;
  }

  private teardown(): void {
    this.online = false;
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
    const socket = this.socket;
    this.socket = null;
    this.mux?.close("link torn down");
    this.mux = null;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    }
  }
}
