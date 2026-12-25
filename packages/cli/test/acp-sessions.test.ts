import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpSessionMap, acpSessionStateDir } from "../src/acp-sessions";

describe("ACP session state map", () => {
  test("resolves the override, XDG state home, and home fallback", () => {
    expect(acpSessionStateDir({
      USEAGENT_ACP_STATE_DIR: "/custom/state",
      XDG_STATE_HOME: "/ignored",
      HOME: "/also-ignored",
    })).toBe("/custom/state/useagent/acp-sessions");
    expect(acpSessionStateDir({ XDG_STATE_HOME: "/xdg", HOME: "/home/test" }))
      .toBe("/xdg/useagent/acp-sessions");
    expect(acpSessionStateDir({ HOME: "/home/test" }))
      .toBe("/home/test/.local/state/useagent/acp-sessions");
  });

  test("creates a private directory and atomic private session records", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-mode-"));
    const stateDirectory = join(directory, "nested", "acp-sessions");
    try {
      const sessions = new AcpSessionMap(stateDirectory);
      await sessions.remember("editor-id", "thread-id");
      expect(await sessions.get("editor-id")).toBe("thread-id");
      expect((await stat(stateDirectory)).mode & 0o777).toBe(0o700);
      const stateFile = join(stateDirectory, "editor-id.json");
      expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
      expect(await readFile(stateFile, "utf8")).toContain('"threadId":"thread-id"');
      expect((await readdir(stateDirectory)).some((name) => name.endsWith(".tmp"))).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("preloaded map instances preserve both aliases when they save concurrently", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-concurrent-"));
    try {
      const first = new AcpSessionMap(directory);
      const second = new AcpSessionMap(directory);
      expect(await Promise.all([first.get("editor-one"), second.get("editor-two")]))
        .toEqual([undefined, undefined]);
      await Promise.all([
        first.remember("editor-one", "thread-one"),
        second.remember("editor-two", "thread-two"),
      ]);
      expect(await first.get("editor-one")).toBe("thread-one");
      expect(await second.get("editor-two")).toBe("thread-two");

      const fresh = new AcpSessionMap(directory);
      expect(await fresh.get("editor-one")).toBe("thread-one");
      expect(await fresh.get("editor-two")).toBe("thread-two");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("treats a corrupt record and an unreadable record as absent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-corrupt-"));
    try {
      const corrupt = join(directory, "corrupt.json");
      const unreadable = join(directory, "unreadable.json");
      await writeFile(corrupt, "{not-json", { mode: 0o600 });
      await writeFile(unreadable, JSON.stringify({
        version: 1, sessionId: "unreadable", threadId: "hidden",
      }), { mode: 0o000 });
      const sessions = new AcpSessionMap(directory);
      expect(await sessions.get("corrupt")).toBeUndefined();
      expect(await sessions.get("unreadable")).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("retains only the 500 most recently saved aliases by mtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-limit-"));
    try {
      await Promise.all(Array.from({ length: 501 }, async (_, index) => {
        const sessionId = `session-${index}`;
        const path = join(directory, `${sessionId}.json`);
        await writeFile(path, JSON.stringify({ version: 1, sessionId, threadId: `thread-${index}` }), {
          mode: 0o600,
        });
        const saved = new Date((index + 1) * 1_000);
        await utimes(path, saved, saved);
      }));
      const sessions = new AcpSessionMap(directory);
      await sessions.remember("newest", "newest-thread");
      const stored = (await readdir(directory)).filter((name) => name.endsWith(".json"));
      expect(stored).toHaveLength(500);
      expect(stored).not.toContain("session-0.json");
      expect(stored).not.toContain("session-1.json");
      expect(await sessions.get("session-2")).toBe("thread-2");
      expect(await sessions.get("newest")).toBe("newest-thread");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a directory the user names keeps its rights and every file of its own", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-shared-"));
    try {
      await chmod(directory, 0o755);
      const own = Array.from({ length: 501 }, (_, index) => `settings-${index}.json`);
      await Promise.all(own.map((name) => writeFile(join(directory, name), "{}")));
      const sessions = new AcpSessionMap(acpSessionStateDir({ USEAGENT_ACP_STATE_DIR: directory }));
      await sessions.remember("editor-id", "thread-id");
      expect(await sessions.get("editor-id")).toBe("thread-id");
      expect((await stat(directory)).mode & 0o777).toBe(0o755);
      const left = new Set(await readdir(directory));
      expect(own.filter((name) => !left.has(name))).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("an unwritable state path is best-effort", async () => {
    const directory = await mkdtemp(join(tmpdir(), "useagent-acp-unwritable-map-"));
    const occupied = join(directory, "not-a-directory");
    await writeFile(occupied, "occupied", "utf8");
    try {
      const sessions = new AcpSessionMap(occupied);
      await sessions.remember("editor-id", "thread-id");
      expect(await sessions.get("editor-id")).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
