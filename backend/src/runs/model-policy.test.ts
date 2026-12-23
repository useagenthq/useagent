import { beforeEach, describe, expect, test } from "bun:test";
import {
  CEREBRAS_GEMMA_MODEL,
  CEREBRAS_QWEN_MODEL,
  CODEX_ALLOWED_MODELS,
  DEFAULT_CODEX_MODEL,
  DEFAULT_OPENCODE_MODEL,
  DEEPSEEK_V4_FLASH_MODEL,
  GEMINI_FLASH_MODEL,
  FAST_CODEX_MODEL,
  FAST_OPENCODE_MODEL,
  KIMI_K3_MODEL,
  allowedModelsForEngine,
  defaultModelForEngine,
  isModelAllowedForEngine,
  isPersistedModelAllowedForEngine,
  isReplyModelAllowedForEngine,
  OPENCODE_ALLOWED_MODELS,
  openCodeRuntimeModelId,
} from "./model-policy";
import { FREE_MODEL_LANE_SEED, freeModelLaneCache } from "./free-model-lane";

describe("paid model policy", () => {
  // The app import in other suites adopts the generation the test database
  // migrated in (the seed models in the migration's order); these tests pin
  // the seed itself.
  beforeEach(() => {
    freeModelLaneCache.reset();
  });

  test("uses engine-owned defaults", () => {
    expect(DEFAULT_OPENCODE_MODEL).toBe(FAST_OPENCODE_MODEL);
    expect(DEFAULT_CODEX_MODEL).toBe(FAST_CODEX_MODEL);
    expect(defaultModelForEngine("opencode", {})).toBe(FAST_OPENCODE_MODEL);
    expect(defaultModelForEngine("pi", {})).toBe(FAST_OPENCODE_MODEL);
    expect(defaultModelForEngine("claude", {})).toBe("claude-opus-5");
    expect(defaultModelForEngine("codex", {})).toBe(DEFAULT_CODEX_MODEL);
    expect(
      defaultModelForEngine("codex", {
        CODEX_ALLOWED_MODELS: "gpt-5.4,gpt-5.6-sol",
      }),
    ).toBe("gpt-5.4");
  });

  test("allows only the curated OpenCode and Claude catalogs", () => {
    expect(DEEPSEEK_V4_FLASH_MODEL).toBe("deepseek/deepseek-v4-flash");
    expect(CEREBRAS_QWEN_MODEL).toBe("cerebras/qwen-3.8-27b");
    for (const model of Object.values(OPENCODE_ALLOWED_MODELS).flat()) {
      expect(isModelAllowedForEngine("opencode", model)).toBe(true);
    }
    expect(isModelAllowedForEngine("opencode", "openai/unbounded")).toBe(false);
    expect(isModelAllowedForEngine("opencode", "openai/gpt-5.6-sol-pro")).toBe(false);
    expect(isModelAllowedForEngine("opencode", KIMI_K3_MODEL)).toBe(true);
    expect(isModelAllowedForEngine("opencode", DEEPSEEK_V4_FLASH_MODEL)).toBe(true);
    expect(isModelAllowedForEngine("opencode", GEMINI_FLASH_MODEL)).toBe(true);
    expect(isModelAllowedForEngine("claude", "openai/gpt-5.6-sol")).toBe(false);
    expect(isModelAllowedForEngine("claude", KIMI_K3_MODEL)).toBe(false);
  });

  test("free lane ids map to the runtime id their provider understands", () => {
    expect(openCodeRuntimeModelId("vendor/model:free")).toBe("openrouter/vendor/model:free");
    expect(openCodeRuntimeModelId("opencode/big-pickle:free")).toBe("opencode/big-pickle");
    expect(isPersistedModelAllowedForEngine("opencode", "opencode/big-pickle:free")).toBe(true);
    expect(isModelAllowedForEngine("opencode", "opencode/big-pickle:free")).toBe(false);
    expect(() => openCodeRuntimeModelId("opencode/claude-opus-5")).toThrow(/Unsupported OpenCode model provider/);
  });

  test("free OpenRouter slugs are an OpenCode-only lane", () => {
    // The dynamic lane serves its curated seed here (no catalog fetch in tests);
    // the fetched-lane behavior is covered in free-model-lane.test.ts.
    expect(FREE_MODEL_LANE_SEED.length).toBeGreaterThan(0);
    for (const model of FREE_MODEL_LANE_SEED) {
      expect(model.endsWith(":free")).toBe(true);
      expect(isModelAllowedForEngine("opencode", model)).toBe(true);
      expect(isModelAllowedForEngine("pi", model)).toBe(false);
      expect(isModelAllowedForEngine("daytona", model)).toBe(false);
      expect(isModelAllowedForEngine("claude", model)).toBe(false);
      expect(isModelAllowedForEngine("codex", model, {})).toBe(false);
      expect(isModelAllowedForEngine("chat", model, {})).toBe(false);
    }
    // Grouped after the paid catalog, and only in the OpenCode manifest.
    expect(allowedModelsForEngine("opencode", {})).toEqual([
      ...Object.values(OPENCODE_ALLOWED_MODELS).flat(),
      ...FREE_MODEL_LANE_SEED,
    ]);
    expect(allowedModelsForEngine("pi", {})).not.toContain(FREE_MODEL_LANE_SEED[0]);
    // The lane never changes the engine default.
    expect(defaultModelForEngine("opencode", {})).toBe(FAST_OPENCODE_MODEL);
  });

  test("durable OpenCode replay accepts only provider-qualified free variants beyond the live lane", () => {
    expect(isModelAllowedForEngine("opencode", CEREBRAS_GEMMA_MODEL)).toBe(false);
    expect(isPersistedModelAllowedForEngine("opencode", CEREBRAS_GEMMA_MODEL)).toBe(true);
    expect(
      isReplyModelAllowedForEngine(
        "opencode",
        CEREBRAS_GEMMA_MODEL,
        CEREBRAS_GEMMA_MODEL,
      ),
    ).toBe(true);
    expect(isModelAllowedForEngine("opencode", "rotated/model:free")).toBe(false);
    expect(isPersistedModelAllowedForEngine("opencode", "rotated/model:free")).toBe(true);
    expect(isPersistedModelAllowedForEngine("opencode", "not-qualified:free")).toBe(false);
    expect(isPersistedModelAllowedForEngine("pi", "rotated/model:free")).toBe(false);
    expect(isPersistedModelAllowedForEngine("opencode", "rotated/model:paid")).toBe(false);
    expect(
      isReplyModelAllowedForEngine(
        "opencode",
        "rotated/model:free",
        "rotated/model:free",
      ),
    ).toBe(true);
    expect(
      isReplyModelAllowedForEngine(
        "opencode",
        "rotated/switched:free",
        "rotated/model:free",
      ),
    ).toBe(false);
  });

  test("Codex allowlist is explicit and deployment-configurable", () => {
    expect(isModelAllowedForEngine("codex", "gpt-5.6-sol", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-5.6-terra", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-5.6-luna", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-6-astra", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-6-luna", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-6-sol", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "gpt-6.1-sol", {})).toBe(true);
    expect(isModelAllowedForEngine("codex", "openai/gpt-5.6-sol", {})).toBe(false);
    expect(isModelAllowedForEngine("codex", "gpt-5", {})).toBe(false);
    expect(isModelAllowedForEngine("codex", "gpt-unlisted", {})).toBe(false);
    expect(
      isModelAllowedForEngine("codex", "gpt-5.4", {
        CODEX_ALLOWED_MODELS: "gpt-5.6-sol,gpt-5.4",
      }),
    ).toBe(true);
  });

  test("exposes engine-specific model catalogs using backend policy ids", () => {
    expect(CODEX_ALLOWED_MODELS).toEqual([
      "gpt-5.6-luna",
      "gpt-5.6-terra",
      "gpt-5.6-sol",
      "gpt-6.3-astra",
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6-sol",
      "gpt-6.1-sol",
    ]);
    expect(allowedModelsForEngine("codex", {})).toEqual(CODEX_ALLOWED_MODELS);
    expect(
      allowedModelsForEngine("codex", {
        CODEX_ALLOWED_MODELS: "gpt-5.6-luna,gpt-5.4",
      }),
    ).toEqual(["gpt-5.6-luna", "gpt-5.4"]);
    expect(allowedModelsForEngine("chat", {})).toContain("anthropic/claude-sonnet-5");
    expect(isModelAllowedForEngine("chat", "anthropic/claude-sonnet-5", {})).toBe(true);
    expect(isModelAllowedForEngine("chat", "openai/unbounded", {})).toBe(false);
    expect(allowedModelsForEngine("opencode", {})).toEqual([
      ...Object.values(OPENCODE_ALLOWED_MODELS).flat(),
      ...FREE_MODEL_LANE_SEED,
    ]);
    expect(allowedModelsForEngine("pi", {})).toEqual(
      [
        ...OPENCODE_ALLOWED_MODELS.anthropic,
        ...OPENCODE_ALLOWED_MODELS.openai,
        ...OPENCODE_ALLOWED_MODELS.openrouter,
      ],
    );
  });

  test("mock stays test-friendly", () => {
    expect(isModelAllowedForEngine("mock", "fixture-model")).toBe(true);
  });
});
