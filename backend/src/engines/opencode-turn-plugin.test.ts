import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OPENCODE_TURN_PLUGIN_ENTRY, openCodeTurnPluginCommand } from "./opencode-turn-plugin";

type Server = { name: string; status: { status: string } };
type ToolCall = { tool: string; input: Record<string, unknown> };
type OfferedTool = { description: string; input: { type: string; properties?: Record<string, unknown>; required?: string[] } };

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The plugin's file, found as OpenCode finds it: from the config's folder and the entry in it. */
const pluginFile = (home: string) => join(resolve(home, ".config/opencode", OPENCODE_TURN_PLUGIN_ENTRY), "index.js");

/** Run the plugin's write as a sandbox does, with HOME in a folder of the test's own. */
async function runPluginWrite(home: string): Promise<{ exitCode: number; stderr: string }> {
  mkdirSync(home, { recursive: true });
  const shell = Bun.spawn(["bash", "-c", openCodeTurnPluginCommand()], { env: { ...process.env, HOME: home }, stderr: "pipe" });
  return { exitCode: await shell.exited, stderr: await new Response(shell.stderr).text() };
}

async function writePlugin(home: string): Promise<string> {
  expect(await runPluginWrite(home)).toEqual({ exitCode: 0, stderr: "" });
  return pluginFile(home);
}

/** A tool as OpenCode 2.2.5 lists it: a server's under that server's namespace, which its id starts with. */
const listed = (name: string, namespace?: string) => ({
  id: namespace ? `${namespace}_${name}` : name, name, ...(namespace && { options: { namespace, codemode: true } }),
});

/** Load the written plugin into a stand-in for OpenCode's plugin context. */
async function loadPlugin(state: { servers: Server[]; tools: ReturnType<typeof listed>[]; parentID?: string; listServers?: () => Promise<{ data: Server[] }> }) {
  const file = await writePlugin(tempDir("opencode-turn-plugin-"));
  const hooks = new Map<string, (event: unknown) => unknown>();
  const hook = async (name: string, run: (event: unknown) => unknown) => void hooks.set(name, run);
  const plugin = (await import(file)) as { default: { id: string; setup: (ctx: unknown) => Promise<void> } };
  await plugin.default.setup({
    session: { hook, get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: state.parentID }) },
    tool: { hook, list: async () => state.tools },
    mcp: { list: state.listServers ?? (async () => ({ data: state.servers })) },
  });
  return {
    prompt: async () => { await hooks.get("prompt")!({ sessionID: "ses_1" }); },
    call: async (event: ToolCall) => { await hooks.get("execute.before")!(event); return event.input; },
    offer: async (request: string, tools: Record<string, OfferedTool>) => { await hooks.get(request)!({ tools }); return tools; },
  };
}

const gateway = (status: string): Server => ({ name: "useagent", status: { status } });

describe("the OpenCode turn plugin", () => {
  test("a prompt on a fresh server waits until the gateway's tools are listed, not just connected", async () => {
    const state = { servers: [gateway("pending")], tools: [listed("shell")] };
    const plugin = await loadPlugin(state);
    let sent = false;
    const prompt = plugin.prompt().then(() => { sent = true; });
    await Bun.sleep(80);
    expect(sent).toBe(false);
    state.servers = [gateway("connected")];
    await Bun.sleep(80);
    expect(sent).toBe(false);
    // Another server's tools, whose name only begins like the gateway's.
    state.servers = [gateway("connected"), { name: "useagent_memory", status: { status: "connected" } }];
    state.tools = [listed("search", "useagent_memory"), listed("shell")];
    await Bun.sleep(80);
    expect(sent).toBe(false);
    state.tools = [listed("memory_search", "useagent"), listed("shell")];
    // At once, not only when the 15 seconds are over.
    expect(await Promise.race([prompt.then(() => "sent"), Bun.sleep(1_000).then(() => "waiting")])).toBe("sent");
  });

  test("a prompt does not wait for a gateway that failed or is not configured, nor for another server", async () => {
    for (const servers of [[], [gateway("failed")], [{ name: "other", status: { status: "pending" } }]]) {
      await (await loadPlugin({ servers, tools: [listed("shell")] })).prompt();
    }
  });

  test("a prompt goes out after 15 seconds, and OpenCode is asked no more, even when it never answers", async () => {
    for (const answers of [true, false]) {
      let asked = 0;
      const plugin = await loadPlugin({
        servers: [],
        tools: [],
        listServers: () => {
          asked += 1;
          return answers ? Promise.resolve({ data: [gateway("pending")] }) : new Promise(() => {});
        },
      });
      const { setTimeout: realSetTimeout } = globalThis;
      const waits: number[] = [];
      // The plugin's own clock, a thousand times faster.
      globalThis.setTimeout = ((run: () => void, ms: number) => {
        if (ms > 1_000) waits.push(ms);
        return realSetTimeout(run, ms > 1_000 ? ms / 1_000 : ms);
      }) as typeof setTimeout;
      try {
        await plugin.prompt();
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      expect(waits).toEqual([15_000]);
      const atExpiry = asked;
      await Bun.sleep(80);
      expect(asked).toBeLessThanOrEqual(atExpiry + 1);
      const settled = asked;
      await Bun.sleep(80);
      expect(asked).toBe(settled);
    }
  });

  test("a subagent's prompt does not wait again for a gateway its turn has waited for", async () => {
    const plugin = await loadPlugin({ servers: [gateway("pending")], tools: [listed("shell")], parentID: "ses_0" });
    expect(await Promise.race([plugin.prompt().then(() => "sent"), Bun.sleep(1_000).then(() => "waiting")])).toBe("sent");
  });

  test("the model is offered a subagent tool without the background, in every kind of request", async () => {
    // OpenCode 2.2.5's own words, and the list of agents it adds below them.
    const kept = ["Foreground (default) runs the subagent to completion and returns its final response."];
    const agents = ["", "Available subagents:", "- watcher: Use background knowledge to watch a log."];
    const properties = { agent: { type: "string" }, prompt: { type: "string" } };
    const plugin = await loadPlugin({ servers: [], tools: [] });
    for (const request of ["context", "compaction", "generate"]) {
      const shell = { description: "Run it", input: { type: "object", properties: { background: { type: "boolean" } }, required: [] } };
      const subagent = {
        description: [
          ...kept,
          "Background mode (background=true) launches it asynchronously and returns immediately; you are notified when it finishes.",
          "Use background only for independent work that can run while you continue elsewhere.",
          ...agents,
        ].join("\n"),
        input: { type: "object", properties: { ...properties, background: { type: "boolean" } }, required: ["agent", "prompt"] },
      };
      expect(await plugin.offer(request, { subagent, shell: structuredClone(shell) })).toEqual({
        subagent: { description: [...kept, ...agents].join("\n"), input: { type: "object", properties, required: ["agent", "prompt"] } },
        shell,
      });
      // An agent that may start none is offered no such tool.
      expect(await plugin.offer(request, {})).toEqual({});
    }
  });

  test("a schema another plugin gave the tool: background goes from required too, and one without properties is left alone", async () => {
    const plugin = await loadPlugin({ servers: [], tools: [] });
    const offer = async (input: OfferedTool["input"]) =>
      (await plugin.offer("context", { subagent: { description: "Runs an agent", input } })).subagent!.input;
    expect(await offer({ type: "object", properties: { prompt: {}, background: {} }, required: ["prompt", "background"] }))
      .toEqual({ type: "object", properties: { prompt: {} }, required: ["prompt"] });
    expect(await offer({ type: "object", properties: { prompt: {}, background: {} } })).toEqual({ type: "object", properties: { prompt: {} } });
    expect(await offer({ type: "object" })).toEqual({ type: "object" });
  });

  test("a call that still asks for the background fails and says how to run the agent; every other call is left alone", async () => {
    const plugin = await loadPlugin({ servers: [], tools: [] });
    const input = { agent: "general", prompt: "Review it" };
    await expect(plugin.call({ tool: "subagent", input: { ...input, background: true } })).rejects.toThrow(/did not start.*again without background/);
    expect(await plugin.call({ tool: "subagent", input: { ...input, background: false } })).toEqual({ ...input, background: false });
    expect(await plugin.call({ tool: "subagent", input: { ...input } })).toEqual(input);
    expect(await plugin.call({ tool: "shell", input: { command: "sleep 1", background: true } })).toEqual({ command: "sleep 1", background: true });
  });

  test("its id is its own place's: a copy a user keeps elsewhere has another, so neither turns the other on or off", async () => {
    const file = await writePlugin(tempDir("opencode-turn-plugin-"));
    const copy = join(tempDir("opencode-turn-plugin-"), "mine.js");
    await Bun.write(copy, Bun.file(file));
    const idOf = async (path: string) => ((await import(path)) as { default: { id: string } }).default.id;
    expect(await idOf(file)).toBe(`useagent.turn.${file}`);
    expect(await idOf(copy)).toBe(`useagent.turn.${copy}`);
  });

  test("the next turn leaves an unchanged plugin alone and brings an older one up to date", async () => {
    const home = tempDir("opencode-turn-plugin-");
    const file = await writePlugin(home);
    const written = await Bun.file(file).text();
    utimesSync(file, 1_000, 1_000);
    await writePlugin(home);
    expect(statSync(file).mtimeMs).toBe(1_000_000);
    await Bun.write(file, "export default {}");
    await writePlugin(home);
    expect(await Bun.file(file).text()).toBe(written);
    expect(readdirSync(join(file, ".."))).toEqual(["index.js"]);
  });

  test("a user's own OpenCode plugins, under any name, are left alone", async () => {
    const home = tempDir("opencode-turn-plugin-");
    const plugins = join(home, ".config/opencode/plugins");
    for (const path of [join(plugins, "useagent-turn.js"), join(home, ".config/opencode/useagent-turn.next")]) {
      await Bun.write(path, "mine");
      await writePlugin(home);
      expect(await Bun.file(path).text()).toBe("mine");
    }
    expect(readdirSync(plugins)).toEqual(["useagent-turn.js"]);
    // Nor does a plain file in the folder's place stop the turn.
    const other = tempDir("opencode-turn-plugin-");
    await Bun.write(join(other, ".config/opencode/plugins"), "mine");
    await writePlugin(other);
    expect(await Bun.file(join(other, ".config/opencode/plugins")).text()).toBe("mine");
  });

  test("nothing is written through a link: a linked file is replaced, a linked folder refused", async () => {
    const elsewhere = tempDir("opencode-turn-plugin-");
    await Bun.write(join(elsewhere, "index.js"), "mine");
    const home = tempDir("opencode-turn-plugin-");
    const file = await writePlugin(home);
    const written = await Bun.file(file).text();
    await Bun.file(file).delete();
    symlinkSync(join(elsewhere, "index.js"), file);
    await writePlugin(home);
    expect(lstatSync(file).isFile()).toBe(true);
    expect(await Bun.file(file).text()).toBe(written);
    for (const [index, folder] of [".useagent", ".useagent/opencode-turn"].entries()) {
      const linked = join(home, `linked-${index}`);
      mkdirSync(join(linked, folder, ".."), { recursive: true });
      symlinkSync(elsewhere, join(linked, folder));
      expect((await runPluginWrite(linked)).exitCode).not.toBe(0);
    }
    expect(readdirSync(elsewhere)).toEqual(["index.js"]);
    expect(await Bun.file(join(elsewhere, "index.js")).text()).toBe("mine");
  });
});
