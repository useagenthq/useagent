import { describe, expect, test } from "bun:test";
import type { SandboxHandle } from "../sandboxes/provider";
import {
  DESKTOP_CDP_RELAY_PORT,
  desktopCdpRelaySource,
  desktopCdpRelayToken,
  ensureDesktopCdpRelayFiles,
  providerCdpRelayProbeCommand,
  resetDesktopCdpRelayTokensForTest,
} from "./desktop-cdp-relay";
import { SANDBOX_STATE_DIR } from "../sandboxes/sandbox-names";

describe("authenticated desktop CDP relay", () => {
  test("derives the provider probe hex port from the relay port", () => {
    const defaultProbe = providerCdpRelayProbeCommand();
    const defaultHex = defaultProbe.match(/00000000:([0-9A-F]{4})/)?.[1];

    expect(DESKTOP_CDP_RELAY_PORT).toBe(19_222);
    expect(defaultProbe).toContain("00000000:4B16");
    expect(defaultHex).toBe("4B16");
    expect(parseInt(defaultHex!, 16)).toBe(DESKTOP_CDP_RELAY_PORT);
    expect(providerCdpRelayProbeCommand(9222)).toContain("00000000:2406");
    expect(providerCdpRelayProbeCommand(80)).toContain("00000000:0050");
    expect(providerCdpRelayProbeCommand(65_535)).toContain("00000000:FFFF");
  });

  test("limits the provider-facing surface and keeps raw CDP on loopback", () => {
    const source = desktopCdpRelaySource();

    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(source)).not.toThrow();
    expect(source).toContain('server.listen(PORT, "0.0.0.0")');
    expect(source).toContain('connect(9222, "127.0.0.1"');
    expect(source).toContain('path.startsWith("/devtools/page/")');
    expect(source).toContain('["/json/list", "/json/version"]');
    expect(source).toContain("timingSafeEqual");
    expect(source).not.toContain("/json/new");
    // The relay owns the browser's lifecycle: health without touching it, a start on demand, a loopback door for the sandbox's own tools.
    expect(source).toContain('path === "/healthz"');
    expect(source).toContain('spawn("sh", [LAUNCH]');
    expect(source).toContain('local.listen(LOCAL_PORT, "127.0.0.1")');
    expect(source).not.toContain("while (true)");
  });

  test("stores a private per-sandbox token outside process arguments", async () => {
    resetDesktopCdpRelayTokensForTest();
    const files = new Map<string, Buffer>();
    const commands: string[] = [];
    const sandbox = {
      id: "relay-sandbox",
      fs: {
        downloadFile: async (path: string) => {
          const file = files.get(path);
          if (!file) throw new Error("missing file");
          return file;
        },
        uploadFile: async (file: Buffer, path: string) => files.set(path, file),
      },
      process: {
        executeCommand: async (command: string) => {
          commands.push(command);
          return { exitCode: 0, result: "" };
        },
      },
    } as unknown as SandboxHandle;

    const token = await ensureDesktopCdpRelayFiles(sandbox, "/home/daytona");

    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(files.get(`/home/daytona/${SANDBOX_STATE_DIR}/cdp-relay.token`)?.toString()).toBe(`${token}\n`);
    expect(files.has(`/home/daytona/${SANDBOX_STATE_DIR}/cdp-relay.mjs`)).toBe(true);
    expect(commands.join("\n")).not.toContain(token);
    await expect(desktopCdpRelayToken(sandbox)).resolves.toBe(token);
  });
});
