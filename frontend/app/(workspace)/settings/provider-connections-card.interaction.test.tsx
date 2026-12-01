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
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/provider-connections") {
      providerConnectionReads += 1;
      return providerConnectionReads === 1
        ? new Response("unavailable", { status: 500 })
        : Response.json({ connections: [] });
    }
    if (path === "/api/config") {
      return Response.json({ engines: [], providers: {} });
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
  test("a failed load shows Retry, and Retry renders the provider summary without a render error", async () => {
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

    expect(container.textContent).toContain("Couldn’t reach the backend");
    const retry = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Retry",
    );
    expect(retry).toBeDefined();

    await act(async () => {
      retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    await flush();

    expect(providerConnectionReads).toBe(2);
    expect(container.textContent).toContain("0 of 4 providers connected");
    expect(container.textContent).toContain("OpenAI");
    expect(container.textContent).not.toContain("Couldn’t reach the backend");
    expect(consoleErrors).toEqual([]);
  });
});
