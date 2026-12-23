import { afterEach, describe, expect, test } from "bun:test";
import { resolveFleetBatchTasks } from "./batch-service";

const previousChat = process.env.CHAT;
const previousChatModel = process.env.CHAT_MODEL;
const previousProviderAccounts = process.env.PROVIDER_ACCOUNTS;

afterEach(() => {
  if (previousChat === undefined) delete process.env.CHAT;
  else process.env.CHAT = previousChat;
  if (previousChatModel === undefined) delete process.env.CHAT_MODEL;
  else process.env.CHAT_MODEL = previousChatModel;
  if (previousProviderAccounts === undefined) delete process.env.PROVIDER_ACCOUNTS;
  else process.env.PROVIDER_ACCOUNTS = previousProviderAccounts;
});

describe("fleet batch model validation", () => {
  test("keeps the task index and lists the offered models", async () => {
    process.env.CHAT = "on";
    process.env.CHAT_MODEL = "anthropic/claude-sonnet-5";
    process.env.PROVIDER_ACCOUNTS = "";

    expect(await resolveFleetBatchTasks("org-1", [
      { prompt: "check the batch", engine: "chat", model: "unknown/model", repos: [] },
    ])).toEqual({
      ok: false,
      status: 400,
      body: {
        error: "model_not_allowed",
        engine: "chat",
        model: "unknown/model",
        message: "unknown/model is not offered for Chat. Pick one of the listed models.",
        models: [
          "anthropic/claude-sonnet-5",
          "anthropic/claude-opus-5.6",
          "anthropic/claude-sonnet-5.6",
          "openai/gpt-6.3-astra",
          "anthropic/claude-opus-4.8",
          "anthropic/claude-haiku-4.5",
          "z-ai/glm-5.2",
        ],
        index: 0,
      },
    });
  });
});
