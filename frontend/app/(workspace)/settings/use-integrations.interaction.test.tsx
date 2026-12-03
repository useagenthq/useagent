import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntegrationConnections } = await import("./integration-connections");

const permissions = { scopes: [], actionCount: 0, effects: [], approvals: [] };

function disconnected(provider: string, displayName: string) {
  return {
    provider,
    displayName,
    description: `${displayName} integration.`,
    backend: "openconnector",
    authMethod: "oauth2",
    managed: false,
    configured: true,
    connectAvailable: true,
    disconnectAvailable: false,
    status: "unavailable",
    degradationReason: null,
    permissions,
    connection: null,
  };
}

function connected(provider: string, displayName: string) {
  return {
    ...disconnected(provider, displayName),
    connectAvailable: false,
    disconnectAvailable: true,
    status: "connected",
    connection: {
      id: `${provider}-connection`,
      provider,
      owner: { type: "user", userId: "user-1" },
      status: "connected",
      account: { displayName: `${displayName} workspace` },
      scopes: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastVerifiedAt: "2026-12-01T00:00:00.000Z",
      revokedAt: null,
    },
  };
}

function unavailable(provider: string, displayName: string) {
  return {
    ...disconnected(provider, displayName),
    configured: false,
    connectAvailable: false,
    degradationReason: "Connector is not configured on this server.",
  };
}

function connectionWarning(
  provider: string,
  displayName: string,
  status: "reauth_required" | "unhealthy",
  degradationReason: string,
) {
  const integration = connected(provider, displayName);
  return {
    ...integration,
    connectAvailable: true,
    status,
    degradationReason,
    connection: { ...integration.connection, status },
  };
}

const originalFetch = globalThis.fetch;
const originalOpen = window.open;
const originalEventSource = globalThis.EventSource;
const originalLocation = `${window.location.pathname}${window.location.search}${window.location.hash}`;
let integrations: unknown[] = [];
let integrationFetch: Promise<Response> | null = null;
let connectStatus = 200;
let disconnectStatus = 204;
let connectStarts = 0;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(query = "", waitForLoad = true) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<IntegrationConnections query={query} />);
  });
  if (waitForLoad) await flush();
}

function rowFor(displayName: string): HTMLLIElement {
  const row = Array.from(container?.querySelectorAll("li") ?? []).find((candidate) =>
    Array.from(candidate.querySelectorAll("p")).some(
      (paragraph) => paragraph.textContent === displayName,
    ),
  );
  if (!row) throw new Error(`no integration row for ${displayName}`);
  return row;
}

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

function buttonIn(row: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(row.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`no ${label} button`);
  return button;
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  globalThis.EventSource = class {
    addEventListener() {}
    close() {}
  } as unknown as typeof EventSource;
  integrations = [disconnected("linear", "Linear"), disconnected("notion", "Notion")];
  integrationFetch = null;
  connectStatus = 200;
  disconnectStatus = 204;
  connectStarts = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/integrations" && (!init?.method || init.method === "GET")) {
      if (integrationFetch) return integrationFetch;
      return Response.json({ integrations });
    }
    if (path.endsWith("/connect") && init?.method === "POST") {
      connectStarts += 1;
      if (connectStatus !== 200) return new Response("failed", { status: connectStatus });
      return Response.json({
        redirectUrl: "https://example.test/authorize",
        state: "state-1",
        expiresAt: "2000-01-01T00:00:00.000Z",
      });
    }
    if (path === "/api/integrations/callback" && init?.method === "POST") {
      return new Response("failed", { status: 500 });
    }
    if (path.includes("/api/integrations/") && init?.method === "DELETE") {
      return new Response(null, { status: disconnectStatus });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
  window.open = originalOpen;
  window.history.replaceState({}, "", originalLocation);
  if (originalEventSource) globalThis.EventSource = originalEventSource;
  else delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
});

describe("integration connection action errors", () => {
  test("shows a blocked pop-up message only inside the app row that started it", async () => {
    window.open = (() => null) as typeof window.open;
    await mount();
    const linearRow = rowFor("Linear");
    const notionRow = rowFor("Notion");

    await click(buttonIn(linearRow, "Connect"));

    const alert = linearRow.querySelector('[role="alert"]');
    expect(Boolean(alert)).toBe(true);
    expect(alert?.textContent).toBe(
      "Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.",
    );
    expect(buttonIn(linearRow, "Try again").textContent).toBe("Try again");
    expect(
      notionRow.textContent?.includes(
        "Your browser blocked the sign-in window. Allow pop-ups for this site, then try again.",
      ),
    ).toBe(false);
    expect(container?.querySelectorAll('[role="alert"]').length).toBe(1);
  });

  test("shows a timeout with a Try again action that starts the connection again", async () => {
    const popup = {
      closed: false,
      close: () => {},
    } as unknown as Window;
    window.open = (() => popup) as typeof window.open;
    await mount();
    const linearRow = rowFor("Linear");

    await click(buttonIn(linearRow, "Connect"));

    expect(linearRow.querySelector('[role="alert"]')?.textContent).toBe(
      "The sign-in window wasn't finished in time.",
    );
    const tryAgain = buttonIn(linearRow, "Try again");
    await click(tryAgain);
    expect(connectStarts).toBe(2);
  });

  test("hides a timed-out row error after Refresh shows it connected", async () => {
    const popup = { closed: false, close: () => {} } as unknown as Window;
    window.open = (() => popup) as typeof window.open;
    await mount();
    const linearRow = rowFor("Linear");

    await click(buttonIn(linearRow, "Connect"));
    expect(linearRow.querySelector('[role="alert"]')?.textContent).toBe(
      "The sign-in window wasn't finished in time.",
    );

    integrations = [connected("linear", "Linear"), disconnected("notion", "Notion")];
    const refresh = Array.from(container?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Refresh",
    );
    if (!refresh) throw new Error("no Refresh button");
    await click(refresh);

    expect(rowFor("Linear").querySelector('[role="alert"]') === null).toBe(true);
    expect(container?.textContent).not.toContain("The sign-in window wasn't finished in time.");
  });

  test("shows a disconnect failure inside the connected app row", async () => {
    integrations = [connected("linear", "Linear"), disconnected("notion", "Notion")];
    disconnectStatus = 500;
    await mount();
    const linearRow = rowFor("Linear");
    const notionRow = rowFor("Notion");

    await click(buttonIn(linearRow, "Disconnect"));

    expect(linearRow.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't disconnect that integration.",
    );
    expect(notionRow.textContent?.includes("Couldn't disconnect that integration.")).toBe(false);
  });

  test("hides a disconnect failure after Refresh shows the integration disconnected", async () => {
    integrations = [connected("linear", "Linear"), disconnected("notion", "Notion")];
    disconnectStatus = 500;
    await mount();
    const linearRow = rowFor("Linear");

    await click(buttonIn(linearRow, "Disconnect"));
    expect(linearRow.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't disconnect that integration.",
    );

    integrations = [disconnected("linear", "Linear"), disconnected("notion", "Notion")];
    const refresh = Array.from(container?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Refresh",
    );
    if (!refresh) throw new Error("no Refresh button");
    await click(refresh);

    expect(rowFor("Linear").querySelector('[role="alert"]') === null).toBe(true);
    expect(container?.querySelector('[role="alert"]') === null).toBe(true);
  });

  test("shows a generic connection failure inside the app row", async () => {
    connectStatus = 500;
    await mount();
    const linearRow = rowFor("Linear");

    await click(buttonIn(linearRow, "Connect"));

    expect(linearRow.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't complete the connection flow.",
    );
  });

  test("shows a callback failure outside filtered integration rows", async () => {
    window.history.replaceState({}, "", "/settings?state=s1&code=c1");
    await mount("notion");

    const alerts = Array.from(container?.querySelectorAll('[role="alert"]') ?? []);
    expect(
      alerts.some((alert) => alert.textContent === "Couldn't complete the connection flow."),
    ).toBe(true);
    expect(alerts.every((alert) => alert.closest("li") === null)).toBe(true);
  });

  test("shows a failed GitHub app callback inside the GitHub row", async () => {
    integrations = [disconnected("github", "GitHub"), disconnected("notion", "Notion")];
    window.history.replaceState({}, "", "/settings?state=s1&installation_id=42");
    await mount();
    const githubRow = rowFor("GitHub");
    const notionRow = rowFor("Notion");

    expect(githubRow.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn't complete the connection flow.",
    );
    expect(notionRow.querySelector('[role="alert"]') === null).toBe(true);
    expect(container?.querySelectorAll('[role="alert"]').length).toBe(1);
  });
});

describe("integration list presentation", () => {
  test("sorts connected, needs-attention, ready, and unavailable apps in chip order", async () => {
    integrations = [
      unavailable("notion", "Notion"),
      disconnected("linear", "Linear"),
      connectionWarning("slack", "Slack", "unhealthy", "Connection health verification failed."),
      connected("github", "GitHub"),
      connectionWarning("outlook", "Outlook", "reauth_required", "Reconnect to restore access."),
      disconnected("discord", "Discord"),
      unavailable("gmail", "Gmail"),
    ];
    await mount();

    const names = Array.from(container?.querySelectorAll("li") ?? []).map(
      (row) => row.querySelector("p")?.textContent,
    );
    expect(names).toEqual([
      "GitHub",
      "Slack",
      "Outlook",
      "Linear",
      "Discord",
      "Notion",
      "Gmail",
    ]);
  });

  test("matches the unavailable chip and connected count when a runtime is missing", async () => {
    integrations = [{ ...connected("github", "GitHub"), configured: false }];
    await mount();

    expect(rowFor("GitHub").textContent).toContain("Unavailable");
    expect(rowFor("GitHub").textContent).not.toContain("Connected");
    expect(container?.textContent).toContain("1 app, 0 connected");
  });

  test("moves a repeated catalog reason to one plain notice described by both rows", async () => {
    integrations = [unavailable("notion", "Notion"), unavailable("linear", "Linear")];
    await mount();

    const notice = Array.from(container?.querySelectorAll("p") ?? []).find(
      (paragraph) =>
        paragraph.textContent === "Apps marked Unavailable are not set up on this server yet.",
    );
    expect(notice?.textContent).toBe(
      "Apps marked Unavailable are not set up on this server yet.",
    );
    expect(Boolean(notice?.id)).toBe(true);
    expect(rowFor("Notion").getAttribute("aria-describedby")).toBe(notice?.id ?? null);
    expect(rowFor("Linear").getAttribute("aria-describedby")).toBe(notice?.id ?? null);
    expect(rowFor("Notion").textContent).not.toContain(
      "Connector is not configured on this server.",
    );
    expect(rowFor("Linear").textContent).not.toContain(
      "Connector is not configured on this server.",
    );
  });

  test("keeps one not-configured reason on its row", async () => {
    integrations = [unavailable("notion", "Notion")];
    await mount();

    expect(rowFor("Notion").textContent).toContain("Connector is not configured on this server.");
  });

  test("keeps reconnect and health warnings on their app rows", async () => {
    integrations = [
      unavailable("notion", "Notion"),
      unavailable("linear", "Linear"),
      connectionWarning("github", "GitHub", "reauth_required", "Reconnect to restore access."),
      connectionWarning("slack", "Slack", "unhealthy", "Connection health verification failed."),
    ];
    await mount();

    expect(rowFor("GitHub").textContent).toContain("Reconnect");
    expect(rowFor("GitHub").textContent).toContain("Reconnect to restore access.");
    expect(rowFor("Slack").textContent).toContain("Needs attention");
    expect(rowFor("Slack").textContent).toContain("Connection health verification failed.");
  });

  test("keeps repeated persisted reauthentication warnings on rows without a banner", async () => {
    integrations = [
      {
        ...connectionWarning(
          "github",
          "GitHub",
          "reauth_required",
          "Reconnect to restore access.",
        ),
        configured: false,
      },
      {
        ...connectionWarning(
          "slack",
          "Slack",
          "reauth_required",
          "Reconnect to restore access.",
        ),
        configured: false,
      },
    ];
    await mount();

    expect(container?.querySelectorAll("p[id]").length).toBe(0);
    expect(rowFor("GitHub").textContent).toContain("Unavailable");
    expect(rowFor("Slack").textContent).toContain("Unavailable");
    expect(rowFor("GitHub").textContent).toContain("Reconnect to restore access.");
    expect(rowFor("Slack").textContent).toContain("Reconnect to restore access.");
  });

  test("keeps a ready row warning when catalog rows group the same reason text", async () => {
    integrations = [
      unavailable("notion", "Notion"),
      {
        ...disconnected("linear", "Linear"),
        degradationReason: "Connector is not configured on this server.",
      },
      unavailable("gmail", "Gmail"),
    ];
    await mount();

    expect(container?.textContent).toContain(
      "Apps marked Unavailable are not set up on this server yet.",
    );
    expect(rowFor("Linear").textContent).toContain(
      "Connector is not configured on this server.",
    );
    expect(rowFor("Linear").getAttribute("aria-describedby")).toBe(null);
  });

  test("counts only filtered apps and uses the singular app noun", async () => {
    integrations = [connected("linear", "Linear"), unavailable("notion", "Notion")];
    await mount("notion");

    expect(container?.textContent).toContain("1 app, 0 connected");
    expect(container?.textContent).not.toContain("2 apps, 1 connected");
  });

  test("uses the app noun in loading and empty states", async () => {
    let resolveFetch: (response: Response) => void = () => {};
    integrationFetch = new Promise((resolve) => {
      resolveFetch = resolve;
    });
    await mount("", false);

    expect(container?.textContent).toContain("Loading apps...");
    expect(container?.textContent).not.toContain("Loading integrations...");

    resolveFetch(Response.json({ integrations: [] }));
    await flush();
    expect(container?.textContent).toContain("No apps match your search.");
    expect(container?.textContent).not.toContain("No integrations match your search.");
  });
});
