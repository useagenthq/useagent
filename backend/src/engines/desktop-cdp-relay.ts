import { randomBytes } from "node:crypto";
import type { SandboxHandle } from "../sandboxes/provider";
import { SANDBOX_NAME_PREFIX, SANDBOX_STATE_DIR, SANDBOX_STATE_HOME } from "../sandboxes/sandbox-names";

export const DESKTOP_CDP_RELAY_PORT = 19_222;
export const DESKTOP_CDP_RELAY_VERSION = "2";
/** Chrome's loopback DevTools port; the relay embeds it, so changes require a DESKTOP_CDP_RELAY_VERSION bump to replace retained relays. */
export const BROWSER_CDP_PORT = 9222;
/** Loopback listener the sandbox's own browser tools use; it starts Chrome when it is not running. */
export const DESKTOP_CDP_LOCAL_PORT = 9223;
/** Where the desktop launcher writes the one-shot Chrome start script. */
export const BROWSER_LAUNCH_SCRIPT = `${SANDBOX_STATE_HOME}/browser-launch.sh`;
/** The relay answers with its version under this header; relays already running in retained sandboxes send it. */
const RELAY_VERSION_HEADER = `x-${SANDBOX_NAME_PREFIX}-cdp-relay-version`;

const RELAY_TOKEN_NAME = "cdp-relay.token";
const relayTokens = new Map<string, string>();

export function desktopCdpRelaySource(): string {
  return String.raw`import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { homedir } from "node:os";

const PORT = ${DESKTOP_CDP_RELAY_PORT};
const LOCAL_PORT = ${DESKTOP_CDP_LOCAL_PORT};
const VERSION = ${JSON.stringify(DESKTOP_CDP_RELAY_VERSION)};
const TOKEN = readFileSync(new URL("./${RELAY_TOKEN_NAME}", import.meta.url), "utf8").trim();
const LAUNCH = homedir() + ${JSON.stringify(`/${SANDBOX_STATE_DIR}/browser-launch.sh`)};

function authorized(request) {
  const expected = Buffer.from("Bearer " + TOKEN);
  const header = request.headers.authorization;
  const actual = Buffer.from(Array.isArray(header) ? header[0] ?? "" : header ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function reject(response, status, body) {
  response.writeHead(status, { "content-type": "text/plain", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function browserAnswers() {
  return new Promise((resolve) => {
    const probe = httpRequest({ hostname: "127.0.0.1", port: ${BROWSER_CDP_PORT}, path: "/json/version", method: "GET", timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    probe.on("error", () => resolve(false));
    probe.on("timeout", () => { probe.destroy(); resolve(false); });
    probe.end();
  });
}

// The browser is started when something needs it and left alone otherwise: a
// window the user closed stays closed until the next browser use.
let starting = null;
function ensureBrowser() {
  if (starting) return starting;
  starting = (async () => {
    if (await browserAnswers()) return true;
    const child = spawn("sh", [LAUNCH], { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // a failed spawn shows up as a browser that never answers, below
    child.unref();
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (await browserAnswers()) return true;
    }
    return false;
  })().finally(() => { starting = null; });
  return starting;
}

function proxyRequest(request, response) {
  const upstream = httpRequest({ hostname: "127.0.0.1", port: ${BROWSER_CDP_PORT}, path: request.url, method: "GET" }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, { ...upstreamResponse.headers, ${JSON.stringify(RELAY_VERSION_HEADER)}: VERSION });
    upstreamResponse.pipe(response);
  });
  upstream.on("error", () => reject(response, 502, "upstream unavailable"));
  upstream.end();
}

function proxyUpgrade(request, socket, head) {
  const upstream = connect(${BROWSER_CDP_PORT}, "127.0.0.1", () => {
    const headers = [];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index];
      if (["authorization", "host"].includes(name.toLowerCase())) continue;
      headers.push(name + ": " + request.rawHeaders[index + 1]);
    }
    upstream.write("GET " + request.url + " HTTP/1.1\r\nHost: 127.0.0.1:${BROWSER_CDP_PORT}\r\n" + headers.join("\r\n") + "\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

// The plane's authenticated entry: bounded page routes, plus a health answer that leaves the browser alone.
const server = createServer(async (request, response) => {
  if (!authorized(request)) return reject(response, 401, "unauthorized");
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (request.method === "GET" && path === "/healthz") {
    response.writeHead(200, { "content-type": "application/json", ${JSON.stringify(RELAY_VERSION_HEADER)}: VERSION });
    return response.end(JSON.stringify({ relay: VERSION }));
  }
  if (request.method !== "GET" || !["/json/list", "/json/version"].includes(path)) {
    return reject(response, 404, "not found");
  }
  if (!(await ensureBrowser())) return reject(response, 502, "browser did not start");
  proxyRequest(request, response);
});

server.on("upgrade", async (request, socket, head) => {
  if (!authorized(request)) return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  if (!path.startsWith("/devtools/page/")) {
    return socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
  }
  if (!(await ensureBrowser())) return socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  proxyUpgrade(request, socket, head);
});

server.listen(PORT, "0.0.0.0");

// The sandbox's own browser tools come in on loopback without a token; they get the same on-demand start.
const local = createServer(async (request, response) => {
  if (request.method !== "GET") return reject(response, 404, "not found");
  if (!(await ensureBrowser())) return reject(response, 502, "browser did not start");
  proxyRequest(request, response);
});
local.on("upgrade", async (request, socket, head) => {
  if (!(await ensureBrowser())) return socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  proxyUpgrade(request, socket, head);
});
local.listen(LOCAL_PORT, "127.0.0.1");
`;
}

function validRelayToken(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export function desktopCdpRelayProbeCommand(): string {
  return (
    "python3 -c \"import pathlib,urllib.request; " +
    `token=pathlib.Path.home().joinpath('${SANDBOX_STATE_DIR}/cdp-relay.token').read_text().strip(); ` +
    `request=urllib.request.Request('http://127.0.0.1:${DESKTOP_CDP_RELAY_PORT}/healthz',headers={'authorization':'Bearer '+token}); ` +
    `response=urllib.request.urlopen(request,timeout=3); assert response.headers.get('${RELAY_VERSION_HEADER}') == '${DESKTOP_CDP_RELAY_VERSION}'\"`
  );
}

export function providerCdpRelayProbeCommand(port = DESKTOP_CDP_RELAY_PORT): string {
  const portHex = port.toString(16).toUpperCase().padStart(4, "0");
  return `awk '$2 == "00000000:${portHex}" && $4 == "0A" { found=1 } END { exit found ? 0 : 1 }' /proc/net/tcp`;
}

export async function ensureDesktopCdpRelayFiles(
  sandbox: SandboxHandle,
  home: string,
): Promise<string> {
  const tokenPath = `${home}/${SANDBOX_STATE_DIR}/${RELAY_TOKEN_NAME}`;
  const existing = await sandbox.fs
    .downloadFile(tokenPath)
    .then((buffer) => buffer.toString("utf8").trim())
    .catch(() => "");
  const token = validRelayToken(existing) ? existing : randomBytes(32).toString("hex");
  await Promise.all([
    sandbox.fs.uploadFile(Buffer.from(desktopCdpRelaySource()), `${home}/${SANDBOX_STATE_DIR}/cdp-relay.mjs`),
    existing === token
      ? Promise.resolve()
      : sandbox.fs.uploadFile(Buffer.from(`${token}\n`), tokenPath),
  ]);
  const permissions = await sandbox.process.executeCommand(
    `chmod 700 "${SANDBOX_STATE_HOME}" && chmod 600 "${SANDBOX_STATE_HOME}/cdp-relay.token"`,
    undefined,
    undefined,
    5,
  );
  if (permissions.exitCode !== 0) throw new Error("browser control credential permissions failed");
  relayTokens.set(sandbox.id, token);
  return token;
}

export async function desktopCdpRelayToken(sandbox: SandboxHandle): Promise<string> {
  const cached = relayTokens.get(sandbox.id);
  if (cached) return cached;
  const result = await sandbox.process.executeCommand(
    `cat "${SANDBOX_STATE_HOME}/cdp-relay.token"`,
    undefined,
    undefined,
    5,
  );
  const token = result.result?.trim() ?? "";
  if (result.exitCode !== 0 || !validRelayToken(token)) {
    throw new Error("browser control credential is unavailable");
  }
  relayTokens.set(sandbox.id, token);
  return token;
}

export function resetDesktopCdpRelayTokensForTest(): void {
  relayTokens.clear();
}
