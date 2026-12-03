import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AppsMarketplace } = await import("./apps-marketplace");

const permissions = { scopes: [], actionCount: 0, effects: [], approvals: [] };
const originalFetch = globalThis.fetch;
const originalEventSource = globalThis.EventSource;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

const integrations = [
  {
    provider: "linear",
    displayName: "Linear",
    description: "Linear integration.",
    backend: "openconnector",
    authMethod: "oauth2",
    managed: false,
    configured: true,
    connectAvailable: false,
    disconnectAvailable: true,
    status: "connected",
    degradationReason: null,
    permissions,
    connection: {
      id: "linear-connection",
      provider: "linear",
      owner: { type: "user", userId: "user-1" },
      status: "connected",
      account: { displayName: "Linear workspace" },
      scopes: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastVerifiedAt: "2026-12-01T00:00:00.000Z",
      revokedAt: null,
    },
  },
  {
    provider: "notion",
    displayName: "Notion",
    description: "Notion integration.",
    backend: "openconnector",
    authMethod: "oauth2",
    managed: false,
    configured: false,
    connectAvailable: false,
    disconnectAvailable: false,
    status: "unavailable",
    degradationReason: "Connector is not configured on this server.",
    permissions,
    connection: null,
  },
];

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  globalThis.EventSource = class {
    addEventListener() {}
    close() {}
  } as unknown as typeof EventSource;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ integrations })) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(<AppsMarketplace />));
  await flush();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
  if (originalEventSource) globalThis.EventSource = originalEventSource;
  else delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
});

describe("Apps marketplace", () => {
  test("uses the app search label and placeholder without a Featured heading", async () => {
    const input = container?.querySelector("input");
    expect(input?.getAttribute("aria-label")).toBe("Search apps");
    expect(input?.getAttribute("placeholder")).toBe("Search apps");
    expect(container?.textContent).not.toContain("Featured");
  });

  test("updates the state count when search filters the visible apps", async () => {
    expect(container?.textContent).toContain("2 apps, 1 connected");
    const input = container?.querySelector("input");
    if (!input) throw new Error("no Search apps input");

    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
        input,
        "Notion",
      );
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await flush();

    expect(container?.textContent).toContain("1 app, 0 connected");
    expect(container?.textContent).not.toContain("2 apps, 1 connected");
  });
});
