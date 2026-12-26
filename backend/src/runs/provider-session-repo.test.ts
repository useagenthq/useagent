import { describe, expect, test } from "bun:test";
import { db } from "../db/client";
import { runs } from "../db/schema";
import { getThreadProviderSessionState } from "./provider-session-repo";
import "../index";

describe("getThreadProviderSessionState", () => {
  test("requires exact organization, thread, and engine", async () => {
    const threadId = crypto.randomUUID();
    const orgA = `org-a-${crypto.randomUUID()}`;
    const orgB = `org-b-${crypto.randomUUID()}`;
    await db.insert(runs).values([
      {
        id: crypto.randomUUID(), orgId: orgA, userId: "user-a", prompt: "a", model: "gpt-5.6-sol",
        engine: "codex", status: "completed", threadId, engineSessionId: "session-a",
      },
      {
        id: crypto.randomUUID(), orgId: orgB, userId: "user-b", prompt: "b", model: "gpt-5.6-sol",
        engine: "codex", status: "completed", threadId, engineSessionId: "session-b",
      },
    ]);
    expect((await getThreadProviderSessionState(orgA, threadId, "codex", "none")).legacySessionId).toBe("session-a");
    expect((await getThreadProviderSessionState("org-c", threadId, "codex", "none")).legacySessionId).toBeNull();
  });

  test("preserves legacy null-org resume without crossing into tenant rows", async () => {
    const threadId = crypto.randomUUID();
    await db.insert(runs).values({
      id: crypto.randomUUID(), orgId: null, userId: null, prompt: "legacy", model: "gpt-5.6-sol",
      engine: "codex", status: "completed", threadId, engineSessionId: "legacy-session",
    });
    expect((await getThreadProviderSessionState(null, threadId, "codex", "none")).legacySessionId).toBe("legacy-session");
    expect((await getThreadProviderSessionState(`org-${crypto.randomUUID()}`, threadId, "codex", "none")).legacySessionId).toBeNull();
  });

  test("returns the bot roster and resource snapshot hashes the session holds, and omits them for legacy rows", async () => {
    const orgId = `org-${crypto.randomUUID()}`;
    const withAll = crypto.randomUUID();
    const withBotsOnly = crypto.randomUUID();
    const withoutNewFields = crypto.randomUUID();
    await db.insert(runs).values([
      {
        id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
        status: "completed", threadId: withAll, engineSessionId: "session-a",
        preambleHashes: { rules: "r", catalog: "c", bots: "b", resources: "res" },
      },
      {
        id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
        status: "completed", threadId: withBotsOnly, engineSessionId: "session-b",
        preambleHashes: { rules: "r", catalog: "c", bots: "b" },
      },
      {
        id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
        status: "completed", threadId: withoutNewFields, engineSessionId: "session-c",
        preambleHashes: { rules: "r", catalog: "c" },
      },
    ]);
    expect((await getThreadProviderSessionState(orgId, withAll, "codex", "none")).preambleHashes)
      .toEqual({ rules: "r", catalog: "c", bots: "b", resources: "res" });
    expect((await getThreadProviderSessionState(orgId, withBotsOnly, "codex", "none")).preambleHashes)
      .toEqual({ rules: "r", catalog: "c", bots: "b" });
    expect((await getThreadProviderSessionState(orgId, withoutNewFields, "codex", "none")).preambleHashes)
      .toEqual({ rules: "r", catalog: "c" });
  });

  test("persists and caps memoryKeys while keeping legacy rows clean", async () => {
    const orgId = `org-${crypto.randomUUID()}`;
    const withKeys = crypto.randomUUID();
    const oversized = crypto.randomUUID();
    const manyKeys = Array.from({ length: 70 }, (_, i) => `k${i}`);
    await db.insert(runs).values([
      {
        id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
        status: "completed", threadId: withKeys, engineSessionId: "session-k",
        preambleHashes: { rules: "r", catalog: "c", bots: "b", memoryKeys: ["m1", "m2"] },
      },
      {
        id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
        status: "completed", threadId: oversized, engineSessionId: "session-o",
        preambleHashes: { rules: "r", catalog: "c", memoryKeys: ["", ...manyKeys] },
      },
    ]);
    expect((await getThreadProviderSessionState(orgId, withKeys, "codex", "none")).preambleHashes)
      .toEqual({ rules: "r", catalog: "c", bots: "b", memoryKeys: ["m1", "m2"] });
    const capped = (await getThreadProviderSessionState(orgId, oversized, "codex", "none")).preambleHashes;
    expect(capped?.memoryKeys).toHaveLength(64);
    expect(capped?.memoryKeys?.[0]).toBe("k6");
    expect(capped?.memoryKeys?.at(-1)).toBe("k69");
  });

  test("persists and returns botIdentity hash when present and omits it on legacy rows", async () => {
    const orgId = `org-${crypto.randomUUID()}`;
    const withIdentity = crypto.randomUUID();
    await db.insert(runs).values({
      id: crypto.randomUUID(), orgId, userId: "user-a", prompt: "a", model: "gpt-5.6-sol", engine: "codex",
      status: "completed", threadId: withIdentity, engineSessionId: "session-bot",
      preambleHashes: { rules: "r", catalog: "c", bots: "b", botIdentity: "id-hash" },
    });
    expect((await getThreadProviderSessionState(orgId, withIdentity, "codex", "none")).preambleHashes)
      .toEqual({ rules: "r", catalog: "c", bots: "b", botIdentity: "id-hash" });
  });
});
