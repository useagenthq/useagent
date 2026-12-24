import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import type { AppEnv } from "../http";
import { orgScope } from "../middleware/org";
import { requireBrowserWebSocketOrigin } from "../security/browser-websocket-origin";
import { holdConnection } from "../security/live-connections";
import { getCustomerRunForOrg } from "./repo";
import { resolvePreviewSandbox } from "./preview-proxy";
import { errorMessage } from "../util/error-message";
import { withoutSandboxVendor } from "../sandboxes/provider";
import { createTerminalChunkDecoder } from "./terminal-decode";
import { isSandboxTerminalUnavailableError } from "@useagent/sandbox-contract";
import { getThreadExpectedSandbox, PersonalSandboxConnectionUnavailableError } from "../sandboxes/binding";
import { watchThreadSandbox } from "../engines/sandbox-runtime";

/** The notice line the pane recognizes as a declared capability gap (no reconnect loop). */
export const TERMINAL_UNAVAILABLE_NOTICE = "[UseAgent] terminal unavailable:";

export function terminalFailureNotice(error: unknown): string {
  const message = withoutSandboxVendor(errorMessage(error));
  if (error instanceof PersonalSandboxConnectionUnavailableError || isSandboxTerminalUnavailableError(error)) {
    return `\r\n\x1b[2m${TERMINAL_UNAVAILABLE_NOTICE} ${message}\x1b[0m\r\n`;
  }
  if (/not found|no live sandbox/i.test(message)) {
    return "\r\n\x1b[2m[UseAgent] no live sandbox yet\x1b[0m\r\n";
  }
  return `\r\n\x1b[31m[UseAgent] ${message}\x1b[0m\r\n`;
}

// ---------------------------------------------------------------------------
// Interactive terminal — a WebSocket bridge from the browser's xterm.js into
// the LIVE sandbox backing a conversation. Browser ⇄ (this WS) ⇄ Daytona PTY
// (sandbox.process.createPty, itself a WS to the sandbox). The user types into
// the same filesystem their agent works in; nothing here touches the run/event
// log. One PTY per WS connection, killed on disconnect.
// ---------------------------------------------------------------------------

interface PtyLike {
  sendInput(data: string | Uint8Array): Promise<void>;
  resize(cols: number, rows: number): Promise<unknown>;
  kill(): Promise<void>;
  disconnect(): Promise<void>;
  waitForConnection(): Promise<void>;
}

export const terminalRoutes = new Hono<AppEnv>();
terminalRoutes.use("*", orgScope);

terminalRoutes.get(
  "/:id/terminal",
  requireBrowserWebSocketOrigin,
  upgradeWebSocket((c) => {
    // Per-connection state, filled in onOpen (async work happens there — the
    // upgrade callback itself must return handlers synchronously). Capture the
    // route param + org NOW — context reads inside async ws callbacks are not
    // reliable across hono/bun versions.
    const runId = c.req.param("id") ?? "";
    const orgId = c.get("orgId");
    const userId = c.get("userId");
    let pty: PtyLike | null = null;
    let closed = false;
    let unwatch = () => {};
    let release = () => {};

    return {
      onOpen: (_evt, ws) => {
        release = holdConnection(orgId, userId, () => ws.close());
        void (async () => {
          const send = (s: string) => {
            try {
              ws.send(s);
            } catch {
              /* socket already gone */
            }
          };
          try {
            const run = await getCustomerRunForOrg(orgId, runId);
            if (!run) {
              throw new Error(
                `run not found (${runId.slice(0, 8) || "no id"} org=${orgId ?? "none"})`,
              );
            }
            const expectedSandbox = run.expectedSandbox ?? await getThreadExpectedSandbox(orgId, run.threadId);
            const sandbox = await resolvePreviewSandbox(run.threadId, expectedSandbox);
            const sandboxId = sandbox.id;
            const state = (sandbox as { state?: string }).state;
            if (state === "stopped" || state === "paused" || state === "archived") {
              send("\r\n\x1b[2m[UseAgent] waking sandbox…\x1b[0m\r\n");
              await sandbox.start();
            }

            const cols = Number(c.req.query("cols") ?? 100) || 100;
            const rows = Number(c.req.query("rows") ?? 30) || 30;
            // Streaming decode: PTY output arrives in arbitrary byte chunks,
            // and a multi-byte UTF-8 sequence split across chunks must carry
            // over - non-streaming decode() mangles the tail of every burst
            // into replacement glyphs (the "gibberish on reattach" bug).
            const decodeChunk = createTerminalChunkDecoder();
            const handle = await sandbox.process.createPty({
              id: `useagent-term-${run.id.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`,
              cols,
              rows,
              onData: (data: Uint8Array) => {
                if (!closed) send(decodeChunk(data));
              },
            });
            await handle.waitForConnection();
            pty = handle as unknown as PtyLike;
            // The race where the browser closed while we were provisioning.
            if (closed) {
              await handle.kill().catch(() => {});
              await handle.disconnect().catch(() => {});
              return;
            }
            unwatch = watchThreadSandbox(run.threadId);
            // The shell ended (`exit`, or its sandbox was deleted or replaced):
            // close the socket so the pane reconnects instead of freezing.
            void handle.waitForTermination().then(() => {
              if (closed) return;
              try {
                ws.close();
              } catch {
                /* already closed */
              }
            });
            send("\x1b[2m[UseAgent] connected to sandbox " + sandboxId.slice(0, 8) + "\x1b[0m\r\n");
            await pty.sendInput("cd ~/work 2>/dev/null || cd ~; printf '\\033[2J\\033[H'\n");
          } catch (err) {
            // Missing sandboxes may wake on a later run. Revoked credentials
            // and unavailable capabilities need operator action, not retries.
            send(terminalFailureNotice(err));
            try {
              ws.close();
            } catch {
              /* already closed */
            }
          }
        })();
      },

      onMessage: (evt) => {
        if (!pty) return;
        try {
          const msg = JSON.parse(String(evt.data)) as {
            type?: string;
            data?: string;
            cols?: number;
            rows?: number;
          };
          if (msg.type === "input" && typeof msg.data === "string") {
            void pty.sendInput(msg.data).catch(() => {});
          } else if (msg.type === "resize" && msg.cols && msg.rows) {
            void pty.resize(msg.cols, msg.rows).catch(() => {});
          }
        } catch {
          /* ignore malformed frames */
        }
      },

      onClose: () => {
        closed = true;
        release();
        unwatch();
        const h = pty;
        pty = null;
        if (h) {
          void h.kill().catch(() => {});
          void h.disconnect().catch(() => {});
        }
      },
    };
  }),
);
