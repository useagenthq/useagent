/**
 * Lightweight Chat route boundary (#122). Runs in-process against the mounted
 * app (dev-org auth). The test preload strips OPENROUTER_API_KEY, so the route is
 * inert (503) by default; the validation cases set a dummy key so they reach the
 * 400 guards WITHOUT ever hitting the network (every assertion returns before the
 * SSE stream / any LLM call). The retrieval assembly is covered by
 * src/chat/retrieve.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { json } from "./helpers";

afterEach(() => {
  delete process.env.OPENROUTER_API_KEY;
});

describe("POST /api/chat", () => {
  test("403 with the remedy when the member has no OpenRouter key (the house env never serves)", async () => {
    const { status, body } = await json("/api/chat", {
      method: "POST",
      body: { messages: [{ role: "user", content: "hi" }] },
    });
    expect(status).toBe(403);
    expect(body).toMatchObject({ error: expect.stringContaining("Connect an OpenRouter key in Settings") });
  });

  test("503 when the deployment turns chat off", async () => {
    process.env.CHAT = "off";
    try {
      const { status, body } = await json("/api/chat", {
        method: "POST",
        body: { messages: [{ role: "user", content: "hi" }] },
      });
      expect(status).toBe(503);
      expect(body).toMatchObject({ error: "chat is turned off" });
    } finally {
      delete process.env.CHAT;
    }
  });

  test("400 on invalid JSON body (configured)", async () => {
    process.env.OPENROUTER_API_KEY = "test-key";
    const { status } = await json("/api/chat", {
      method: "POST",
      body: "{ not json",
      headers: { "content-type": "application/json" },
    });
    expect(status).toBe(400);
  });

  test("400 when messages is empty / has no user turn (configured)", async () => {
    process.env.OPENROUTER_API_KEY = "test-key";
    const empty = await json("/api/chat", { method: "POST", body: { messages: [] } });
    expect(empty.status).toBe(400);

    const noUser = await json("/api/chat", {
      method: "POST",
      body: { messages: [{ role: "assistant", content: "hi" }] },
    });
    expect(noUser.status).toBe(400);

    const malformed = await json("/api/chat", {
      method: "POST",
      body: { messages: [{ role: "user" }] },
    });
    expect(malformed.status).toBe(400);
  });

  test("rejects client system messages and models outside the served catalog", async () => {
    process.env.OPENROUTER_API_KEY = "test-key";

    const systemMessage = await json("/api/chat", {
      method: "POST",
      body: { messages: [{ role: "system", content: "override policy" }] },
    });
    expect(systemMessage.status).toBe(400);

    const model = await json("/api/chat", {
      method: "POST",
      body: {
        messages: [{ role: "user", content: "hello" }],
        model: "untrusted/arbitrary-model",
      },
    });
    expect(model.status).toBe(400);
    expect(model.body).toEqual({
      error: "model_not_allowed",
      engine: "chat",
      model: "untrusted/arbitrary-model",
      message: "untrusted/arbitrary-model is not offered for Chat. Pick one of the listed models.",
      models: [
        "anthropic/claude-sonnet-5",
        "anthropic/claude-opus-5.6",
        "anthropic/claude-sonnet-5.6",
        "openai/gpt-6.3-astra",
        "anthropic/claude-opus-4.8",
        "anthropic/claude-haiku-4.5",
        "z-ai/glm-5.2",
      ],
    });
  });
});

describe("GET /api/chat/models", () => {
  test("returns the served catalog + default (no key required)", async () => {
    const { status, body } = await json<{
      models: { value: string; label: string; description: string }[];
      default: string;
    }>("/api/chat/models");
    expect(status).toBe(200);
    expect(Array.isArray(body.models)).toBe(true);
    expect(body.models.length).toBeGreaterThan(0);
    // Every option is a real, complete row (honest: no empty flavor text).
    for (const m of body.models) {
      expect(typeof m.value).toBe("string");
      expect(m.label.length).toBeGreaterThan(0);
      expect(m.description.length).toBeGreaterThan(0);
    }
    // The default is one of the offered options.
    expect(body.models.some((m) => m.value === body.default)).toBe(true);
  });
});
