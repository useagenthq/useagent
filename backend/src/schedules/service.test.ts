import { afterEach, describe, expect, test } from "bun:test";
import { createScheduleForOrg, ScheduleServiceError } from "./service";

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

describe("automation model validation", () => {
  test("lists the models offered for the automation engine", async () => {
    process.env.CHAT = "on";
    process.env.CHAT_MODEL = "anthropic/claude-sonnet-5";
    process.env.PROVIDER_ACCOUNTS = "";

    try {
      await createScheduleForOrg({ orgId: "org-1", userId: null }, {
        name: "Model validation",
        cron: "0 9 * * *",
        prompt: "prepare a report",
        engine: "chat",
        model: "unknown/model",
      });
      throw new Error("expected model validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(400);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "model_not_allowed",
        engine: "chat",
        model: "unknown/model",
        message: "unknown/model is not offered for Chat. Pick one of the listed models.",
        models: [
          "anthropic/claude-sonnet-5",
          "anthropic/claude-opus-4.8",
          "anthropic/claude-haiku-4.5",
          "z-ai/glm-5.2",
        ],
      });
    }
  });

  test("reports an empty model list when the automation owner cannot use the provider", async () => {
    process.env.CHAT = "on";
    process.env.CHAT_MODEL = "anthropic/claude-sonnet-5";
    process.env.PROVIDER_ACCOUNTS = "openrouter:owner@example.com";

    try {
      await createScheduleForOrg({ orgId: "org-1", userId: null }, {
        name: "Restricted model",
        cron: "0 9 * * *",
        prompt: "prepare a report",
        engine: "chat",
        model: "anthropic/claude-sonnet-5",
      });
      throw new Error("expected model validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "model_not_allowed",
        engine: "chat",
        model: "anthropic/claude-sonnet-5",
        message: "anthropic/claude-sonnet-5 is not offered for Chat. No model is offered for Chat right now.",
        models: [],
      });
    }
  });
});
