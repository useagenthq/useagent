import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeEventSource {
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource;
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ProviderConnectionsCard } = await import("./provider-connections-card");
const { ProviderConnectionsProvider } = await import("./use-provider-connections");

const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
let providerConnectionReads = 0;
let consoleErrors: unknown[][] = [];
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;
let connections: unknown[] = [];
let configProviders: Record<string, boolean> = {};
let failConnectionReads = new Set<number>();

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  providerConnectionReads = 0;
  consoleErrors = [];
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args);
  };
  connections = [
    {
      id: "pc_openrouter",
      provider: "openrouter",
      authMethod: "api_key",
      status: "connected",
      metadata: {},
      createdAt: "2026-08-28T00:00:00.000Z",
      updatedAt: "2026-08-28T00:00:00.000Z",
      revokedAt: null,
    },
  ];
  configProviders = {};
  failConnectionReads = new Set([1, 3]);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/provider-connections") {
      providerConnectionReads += 1;
      return failConnectionReads.has(providerConnectionReads)
        ? new Response("unavailable", { status: 500 })
        : Response.json({ connections });
    }
    if (path === "/api/config") {
      return Response.json({ engines: [], providers: configProviders });
    }
    if (path === "/api/provider-connections/openai/chatgpt-oauth/status") {
      return Response.json({ status: { account: null, requiresOpenaiAuth: false } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

afterAll(() => {
  (globalThis as { EventSource?: unknown }).EventSource = originalEventSource;
});

describe("provider connections load failure", () => {
  test("a failed load shows Try again, and Try again renders the provider summary without a render error", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ProviderConnectionsProvider>
          <ProviderConnectionsCard />
        </ProviderConnectionsProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("Couldn’t load this");
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Try again",
    );
    expect(retry).toBeDefined();

    await act(async () => {
      retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(providerConnectionReads).toBe(2);
    expect(container.textContent).toContain("1 of 4 set up.");
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).not.toContain("Couldn’t load this");

    const refresh = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Refresh",
    );
    expect(refresh).toBeDefined();
    await act(async () => {
      refresh?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(providerConnectionReads).toBe(3);
    expect(container.textContent).toContain(
      "Couldn't refresh. Showing the last loaded details.",
    );
    expect(container.textContent).not.toMatch(
      /\b(?:runs?|engines?|deployments?|sandboxes?|metadata|snapshots?)\b|provider connections?/i,
    );
    expect(consoleErrors).toEqual([]);
  });
});

describe("provider connections summary", () => {
  test("an included provider without an org key counts as available", async () => {
    connections = [];
    configProviders = { openrouter: true };
    failConnectionReads.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ProviderConnectionsProvider>
          <ProviderConnectionsCard />
        </ProviderConnectionsProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("0 of 4 set up, 1 included.");
    expect(container.querySelector("svg.text-status-lime-text")).not.toBeNull();
  });

  test("the summary omits the included suffix when no provider is included", async () => {
    connections = [];
    failConnectionReads.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ProviderConnectionsProvider>
          <ProviderConnectionsCard />
        </ProviderConnectionsProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("0 of 4 set up.");
    expect(container.textContent).not.toContain("included");
    expect(container.querySelector("svg.text-status-lime-text")).toBeNull();
  });
});
