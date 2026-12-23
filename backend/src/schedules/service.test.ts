import { afterEach, describe, expect, test } from "bun:test";
import {
  assertDispatchReady,
  createScheduleForOrg,
  ScheduleServiceError,
} from "./service";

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
          "anthropic/claude-opus-5.6",
          "anthropic/claude-sonnet-5.6",
          "openai/gpt-6.3-astra",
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

describe("assertDispatchReady", () => {
  const ready = {
    NODE_ENV: "production",
    USEAGENT_DEV_MODE: "false",
    GATEWAY_PUBLIC_URL: "https://gateway.example.test",
    PROVIDER_GATEWAY_SECRET: "readiness-test-provider-gateway-secret-0123456789",
    ENABLED_ENGINES: "opencode,codex",
    ENGINE_READINESS_OPENCODE: "verified",
    ENGINE_READINESS_CODEX: "verified",
    PROVIDER_HEALTH_OPENAI: "verified",
    PROVIDER_HEALTH_OPENROUTER: "verified",
  };

  test("explains an engine that is enabled but not ready", () => {
    try {
      assertDispatchReady("codex", "gpt-5.6-sol", {
        ...ready,
        ENGINE_READINESS_CODEX: "failed",
      });
      throw new Error("expected unready engine to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "engine_not_ready",
        engine: "codex",
        reason: "not_proven",
        model: "gpt-5.6-sol",
        message:
          "Codex is configured but not ready. Check its provider connection in Settings, then retry.",
      });
    }
  });

  test("identifies a disabled engine", () => {
    try {
      assertDispatchReady("codex", "gpt-5.6-sol", {
        ...ready,
        ENABLED_ENGINES: "opencode",
      });
      throw new Error("expected disabled engine to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "engine_not_enabled",
        engine: "codex",
        model: "gpt-5.6-sol",
        message:
          "Codex is turned off on this server. Pick another engine, or ask whoever runs this server to turn it on.",
      });
    }
  });

  test("explains an engine that this server never runs", () => {
    try {
      assertDispatchReady("mock", "claude-opus-5", ready);
      throw new Error("expected mock to be rejected in production");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "engine_not_enabled",
        engine: "mock",
        model: "claude-opus-5",
        message: "This automation's engine cannot run on this server. Pick another engine, then try again.",
      });
    }
  });

  test("explains Chat when it is not set up", () => {
    try {
      assertDispatchReady("chat", "anthropic/claude-sonnet-5", {
        ...ready,
        ENABLED_ENGINES: "chat,opencode",
        CHAT: "off",
      });
      throw new Error("expected Chat to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "engine_not_ready",
        engine: "chat",
        reason: "not_proven",
        model: "anthropic/claude-sonnet-5",
        message:
          "Chat is not set up on this server. Pick another engine, or ask whoever runs this server to set it up.",
      });
    }
  });

  test("explains an unhealthy selected model provider", () => {
    try {
      assertDispatchReady("opencode", "claude-opus-5", {
        ...ready,
        PROVIDER_HEALTH_ANTHROPIC: "401",
      });
      throw new Error("expected unhealthy model provider to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "model_provider_not_ready",
        engine: "opencode",
        model: "claude-opus-5",
        provider: "anthropic",
        providerHealth: "401",
        message:
          "Anthropic cannot run claude-opus-5. Check provider credentials and billing in Settings, then retry.",
      });
    }
  });

  test("accepts a ready engine and model provider", () => {
    expect(() => assertDispatchReady("opencode", "openai/gpt-5.6-sol", ready)).not.toThrow();
  });

  test("explains the remaining engine and model mismatch", () => {
    try {
      assertDispatchReady("opencode", "made-up/provider-model", ready);
      throw new Error("expected engine and model mismatch to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ScheduleServiceError);
      expect((error as ScheduleServiceError).status).toBe(403);
      expect((error as ScheduleServiceError).body).toEqual({
        error: "engine_model_not_ready",
        engine: "opencode",
        model: "made-up/provider-model",
        message:
          "Pick another engine or model for this automation, or check Settings, then try again.",
      });
    }
  });
});
