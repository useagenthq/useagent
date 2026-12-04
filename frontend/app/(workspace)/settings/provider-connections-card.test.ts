import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ProviderConnectionPanel } from "./provider-connection-panel";
import { ProviderConnectionsCard } from "./provider-connections-card";
import type { ProviderConnectionMeta } from "./provider-connections-data";
import { ProviderConnectionsProvider } from "./use-provider-connections";

function renderProviderConnectionsCard(): string {
  return renderToStaticMarkup(
    createElement(ProviderConnectionsProvider, null, createElement(ProviderConnectionsCard)),
  );
}

test("renders the provider connection summary and loading state before client effects", () => {
  const html = renderProviderConnectionsCard();

  expect(html).not.toContain("0 of 4");
  expect(html).not.toContain("set up");
  expect(html).toContain("Loading model keys.");
  expect(html.split("data-skeleton-row")).toHaveLength(4);
  expect(html).toContain(">Refresh<");
  expect(html).not.toContain("Updates refresh from the org event stream");
});

test("a removed ChatGPT login uses account wording in the provider header", () => {
  const html = renderToStaticMarkup(
    createElement(ProviderConnectionPanel, {
      provider: "openai",
      connection: null,
      oauthConnection: {
        id: "pc_oauth_revoked",
        provider: "openai",
        authMethod: "chatgpt_oauth",
        status: "revoked",
        metadata: {},
        createdAt: "2026-08-28T00:00:00.000Z",
        updatedAt: "2026-08-28T00:00:00.000Z",
        revokedAt: "2026-08-29T00:00:00.000Z",
      },
      codexSandboxExecutionEnabled: false,
      onSaved: async () => {},
    }),
  );
  const header = html.slice(0, html.indexOf("API key"));

  expect(header).toContain("Account removed");
  expect(header).not.toContain("Key removed");
});

test("renders OpenAI connected when OAuth is active and an old API key is revoked", () => {
  const base = {
    metadata: {},
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    revokedAt: null,
    provider: "openai",
  } satisfies Omit<ProviderConnectionMeta, "id" | "authMethod" | "status">;
  const html = renderToStaticMarkup(
    createElement(ProviderConnectionPanel, {
      provider: "openai",
      connection: {
        ...base,
        id: "pc_api",
        authMethod: "api_key",
        status: "revoked",
      },
      oauthConnection: {
        ...base,
        id: "pc_oauth",
        authMethod: "chatgpt_oauth",
        status: "connected",
      },
      codexSandboxExecutionEnabled: false,
      onSaved: async () => {},
    }),
  );
  const apiKeyRow = html.indexOf("API key");

  expect(apiKeyRow).toBeGreaterThan(0);
  expect(html.slice(0, apiKeyRow)).toContain("Connected");
  expect(html.slice(0, apiKeyRow)).not.toContain("Revoked");
  expect(html.slice(apiKeyRow)).toContain("Key removed");
  expect(html).toContain(
    "Use your ChatGPT subscription with Codex while sign-in credentials stay on the server.",
  );
  expect(html).toContain(
    "This server does not offer Codex, and signing in does not start any work.",
  );
});

test("an included model says that no key is needed", () => {
  const html = renderToStaticMarkup(
    createElement(ProviderConnectionPanel, {
      provider: "openrouter",
      connection: null,
      oauthConnection: null,
      codexSandboxExecutionEnabled: null,
      deploymentProvided: true,
      onSaved: async () => {},
    }),
  );
  const header = html.slice(0, html.indexOf("API key"));
  expect(header).toContain("Included, no key needed");
  expect(header).toContain(
    "The OpenRouter key is included, so add your own key only to bill your account.",
  );
  expect(header).not.toContain("No key added");
  // An org key of its own wins over the included key.
  const own = renderToStaticMarkup(
    createElement(ProviderConnectionPanel, {
      provider: "openrouter",
      connection: {
        id: "pc_or",
        provider: "openrouter",
        authMethod: "api_key",
        status: "connected",
        metadata: {},
        createdAt: "2026-08-28T00:00:00.000Z",
        updatedAt: "2026-08-28T00:00:00.000Z",
        revokedAt: null,
      },
      oauthConnection: null,
      codexSandboxExecutionEnabled: null,
      deploymentProvided: true,
      onSaved: async () => {},
    }),
  );
  expect(own).not.toContain("Included, no key needed");
});

test("every model key status avoids internal terms", () => {
  const connection = (status: ProviderConnectionMeta["status"]): ProviderConnectionMeta => ({
    id: `pc_${status}`,
    provider: "openrouter",
    authMethod: "api_key",
    status,
    metadata: {},
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
    revokedAt: status === "revoked" ? "2026-08-29T00:00:00.000Z" : null,
  });
  const render = (
    status: ProviderConnectionMeta["status"] | null,
    deploymentProvided = false,
  ) =>
    renderToStaticMarkup(
      createElement(ProviderConnectionPanel, {
        provider: "openrouter",
        connection: status ? connection(status) : null,
        oauthConnection: null,
        codexSandboxExecutionEnabled: null,
        deploymentProvided,
        onSaved: async () => {},
      }),
    )
      .replace(/<[^>]*>/g, " ")
      .replace(/&[^;]+;/g, " ")
      .replace(/\s+/g, " ");

  const states = [
    ["connected", render("connected")],
    ["needs reauth", render("reauth_required")],
    ["included by server", render(null, true)],
    ["not set", render(null)],
    ["error", render("revoked")],
  ] as const;

  expect(states[0][1]).toContain("Connected");
  expect(states[0][1]).toContain("Your OpenRouter API key is write-only and never shown again.");
  expect(states[0][1]).toContain("Account details saved · Updated");
  expect(states[0][1]).not.toContain("Account details saved. · Updated");
  expect(states[0][1]).toContain("Remove key");
  expect(states[1][1]).toContain("Add a new key");
  expect(states[2][1]).toContain("Included, no key needed");
  expect(states[3][1]).toContain("No key added");
  expect(states[3][1]).not.toContain("Account details");
  expect(states[3][1]).not.toContain("Updated");
  expect(states[4][1]).toContain("Key removed");
  for (const [name, text] of states) {
    expect(text, name).not.toMatch(
      /\b(?:runs?|engines?|deployments?|sandboxes?|metadata|snapshots?)\b|provider connections?/i,
    );
  }
});

test("hides the model-provider count until it has loaded", () => {
  const html = renderProviderConnectionsCard();
  expect(html).not.toContain("0 of 4");
  expect(html).not.toContain("0 of 5");
});
