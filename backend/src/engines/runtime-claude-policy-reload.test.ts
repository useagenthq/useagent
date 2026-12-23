import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHandle } from "../sandboxes/provider";
import { reloadClaudeSessionOnPolicyChange } from "./runtime-claude-policy-reload";
import { RUNTIME_ENVIRONMENT_HOME } from "./runtime-environment";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

/** Turns of chats in one sandbox, whose commands run on this machine with the runtime's home in a scratch folder. */
function chats() {
  const home = mkdtempSync(join(tmpdir(), "claude-policy-reload-"));
  homes.push(home);
  const sandbox = {
    process: {
      async executeCommand(command: string) {
        const run = Bun.spawnSync(["sh", "-c", command.replaceAll(RUNTIME_ENVIRONMENT_HOME, home)]);
        return { exitCode: run.exitCode, result: run.stdout.toString() };
      },
    },
  } as unknown as SandboxHandle;
  const reloads: string[] = [];
  const turn = (threadId: string, reload: () => Promise<boolean> = async () => true, signal = new AbortController().signal) =>
    reloadClaudeSessionOnPolicyChange({
      sandbox, signal, threadId, threadExists: true,
      reload: async (input) => {
        reloads.push(`${input.threadId}: ${input.change}`);
        return await reload();
      },
    });
  return { turn, reloads, stamps: join(home, "caches", "claude-policy-sessions") };
}

test("a chat's session is restarted once for the policy, each chat its own", async () => {
  const { turn, reloads } = chats();
  await turn("thread-1");
  await turn("thread-1");
  await turn("thread-2");
  expect(reloads).toEqual(["thread-1: Claude Code settings", "thread-2: Claude Code settings"]);
});

test("a restart that was declined or failed does not fail the turn, and the next turn tries again", async () => {
  const { turn, reloads } = chats();
  await turn("thread-1", async () => false);
  await turn("thread-1", async () => { throw new Error("the retained native turn is running"); });
  await turn("thread-1");
  await turn("thread-1");
  expect(reloads).toHaveLength(3);
});

test("a link in the stamp's place is replaced, and the file it names is left alone", async () => {
  const { turn, reloads, stamps } = chats();
  await turn("thread-1");
  const [stamp] = readdirSync(stamps);
  const document = join(stamps, "document");
  writeFileSync(document, "the member's own");
  rmSync(join(stamps, stamp!));
  symlinkSync(document, join(stamps, stamp!));
  await turn("thread-1");
  await turn("thread-1");
  expect(reloads).toHaveLength(2);
  expect(readFileSync(document, "utf8")).toBe("the member's own");
  expect(readdirSync(stamps).toSorted()).toEqual([stamp!, "document"].toSorted());
});

test("a Stop during the restart ends the turn", async () => {
  const { turn } = chats();
  const stop = new AbortController();
  const reason = new Error("stopped");
  await expect(turn("thread-1", async () => { stop.abort(reason); throw reason; }, stop.signal)).rejects.toBe(reason);
});
