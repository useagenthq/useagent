import { describe, expect, test } from "bun:test";
import {
  acceptedAuthMethods,
  acceptedProviderConnectionProviders,
} from "./accepted-values";

describe("accepted provider connection values", () => {
  test("lists all offered providers for an operator", () => {
    expect(acceptedProviderConnectionProviders({
      operator: true,
      offered: () => true,
    })).toEqual(["openai", "anthropic", "openrouter", "cerebras", "daytona", "box"]);
  });

  test("hides operator-only providers from a non-operator", () => {
    expect(acceptedProviderConnectionProviders({
      operator: false,
      offered: () => true,
    })).toEqual(["openai", "anthropic", "openrouter", "cerebras"]);
  });

  test("hides a provider not offered to a non-operator", () => {
    expect(acceptedProviderConnectionProviders({
      operator: false,
      offered: (provider) => provider !== "openrouter",
    })).toEqual(["openai", "anthropic", "cerebras"]);
  });

  test("hides a provider not offered to an operator", () => {
    expect(acceptedProviderConnectionProviders({
      operator: true,
      offered: (provider) => provider !== "box",
    })).toEqual(["openai", "anthropic", "openrouter", "cerebras", "daytona"]);
  });

  test("lists provider-specific authentication methods", () => {
    expect(acceptedAuthMethods("openai")).toEqual(["chatgpt_oauth", "api_key"]);
    expect(acceptedAuthMethods("anthropic")).toEqual(["api_key"]);
  });
});
