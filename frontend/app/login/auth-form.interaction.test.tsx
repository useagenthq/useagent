import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/login" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AuthForm } = await import("./auth-form");

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as unknown as AppRouterInstance;

const originalFetch = globalThis.fetch;
let providerConfigReads = 0;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  providerConfigReads = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/auth/provider-config") return new Response("not found", { status: 404 });
    providerConfigReads += 1;
    if (providerConfigReads === 1) return new Response(null, { status: 503 });
    return Response.json({ emailPassword: true, signup: null });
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
});

test("Try again reads provider config again and shows sign-in once the server is back", async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <AppRouterContext.Provider value={router}>
        <AuthForm initialDesktopBridge={null} />
      </AppRouterContext.Provider>,
    );
  });
  await flush();

  expect(container.textContent).toContain("Couldn’t reach UseAgent. Check your connection and try again.");
  expect(container.textContent).not.toContain("Sign-in is unavailable on this server.");
  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Try again");
  expect(retry).toBeDefined();

  await act(async () => {
    retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();

  expect(providerConfigReads).toBe(2);
  expect(container.querySelector('form input[name="email"]')).not.toBeNull();
  expect(container.textContent).not.toContain("Couldn’t reach UseAgent");
});

test("a second failed read keeps the message and gives pending retry feedback", async () => {
  let releaseRetry: ((response: Response) => void) | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/auth/provider-config") return new Response("not found", { status: 404 });
    providerConfigReads += 1;
    if (providerConfigReads === 1) return new Response(null, { status: 503 });
    return new Promise<Response>((resolve) => {
      releaseRetry = resolve;
    });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <AppRouterContext.Provider value={router}>
        <AuthForm initialDesktopBridge={null} />
      </AppRouterContext.Provider>,
    );
  });
  await flush();

  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Try again");
  expect(retry).toBeDefined();

  await act(async () => {
    retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  expect(providerConfigReads).toBe(2);
  expect(retry?.getAttribute("aria-disabled")).toBe("true");
  expect(retry?.textContent).toBe("Trying again…");

  // A second press while the read runs starts no other read.
  await act(async () => {
    retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  expect(providerConfigReads).toBe(2);

  releaseRetry?.(new Response(null, { status: 503 }));
  await flush();

  expect(container.textContent).toContain("Couldn’t reach UseAgent. Check your connection and try again.");
  expect(retry?.hasAttribute("aria-disabled")).toBe(false);
  expect(retry?.textContent).toBe("Try again");
  expect(providerConfigReads).toBe(2);
});

test("an initial unreachable config skips the mount read and retries from the form", async () => {
  let releaseRead: ((response: Response) => void) | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/auth/provider-config") return new Response("not found", { status: 404 });
    providerConfigReads += 1;
    return new Promise<Response>((resolve) => {
      releaseRead = resolve;
    });
  }) as typeof fetch;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <AppRouterContext.Provider value={router}>
        <AuthForm
          initialDesktopBridge={null}
          initialAuthConfig={{
            google: false,
            oidc: null,
            emailPassword: false,
            allowDevOrg: false,
            invitationEmail: null,
            signup: null,
            unreachable: true,
          }}
        />
      </AppRouterContext.Provider>,
    );
  });
  await flush();

  expect(providerConfigReads).toBe(0);
  const retry = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Try again");
  expect(retry).toBeDefined();

  await act(async () => {
    retry?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });

  // While the read runs, the form keeps the message and shows the pending button.
  expect(providerConfigReads).toBe(1);
  expect(container.textContent).toContain("Couldn’t reach UseAgent");
  expect(retry?.getAttribute("aria-disabled")).toBe("true");

  releaseRead?.(Response.json({ emailPassword: true, signup: null }));
  await flush();

  expect(container.querySelector('form input[name="email"]')).not.toBeNull();
  expect(container.textContent).not.toContain("Couldn’t reach UseAgent");
});
