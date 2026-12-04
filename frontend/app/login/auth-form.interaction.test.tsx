import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { AppRouterContext, type AppRouterInstance } from "next/dist/shared/lib/app-router-context.shared-runtime";
import type { AuthConfig } from "@/lib/auth";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/login" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AuthForm } = await import("./auth-form");

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as unknown as AppRouterInstance;

const originalFetch = globalThis.fetch;
const OPEN_AUTH_CONFIG: AuthConfig = {
  google: false,
  oidc: null,
  emailPassword: true,
  allowDevOrg: false,
  invitationEmail: null,
  signup: { inviteCode: false, domains: [] },
};
let providerConfigReads = 0;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderAuthForm(initialMode: "signin" | "signup", config: AuthConfig = OPEN_AUTH_CONFIG) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <AppRouterContext.Provider value={router}>
        <AuthForm initialDesktopBridge={null} initialAuthConfig={config} initialMode={initialMode} />
      </AppRouterContext.Provider>,
    );
  });
}

async function enter(input: HTMLInputElement, value: string) {
  const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    valueSetter?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.requestSubmit();
  });
  await flush();
}

function describedText(input: HTMLInputElement) {
  return (input.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => Array.from(container?.querySelectorAll("[id]") ?? []).find((element) => element.id === id)?.textContent)
    .filter((text): text is string => text != null)
    .join(" ");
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

test("a short sign-up password stays on the password field and sends no request", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ token: null });
  }) as typeof fetch;
  await renderAuthForm("signup");

  const form = container?.querySelector("form") as HTMLFormElement;
  const name = form.elements.namedItem("name") as HTMLInputElement;
  const email = form.elements.namedItem("email") as HTMLInputElement;
  const password = form.elements.namedItem("password") as HTMLInputElement;
  await enter(name, "Person");
  await enter(email, "person@example.com");
  await enter(password, "12345");
  await submit(form);

  expect(describedText(password)).toBe("Use at least 8 characters.");
  expect(password.getAttribute("aria-invalid")).toBe("true");
  const messageId = password.getAttribute("aria-describedby")?.split(" ").find((id) =>
    Array.from(container?.querySelectorAll("[id]") ?? []).some(
      (element) => element.id === id && element.textContent === "Use at least 8 characters.",
    ),
  );
  expect(messageId).toBeDefined();
  expect(document.activeElement).toBe(password);
  expect(container?.textContent).not.toContain("At least 8 characters");
  expect(requests.filter((request) => request === "/api/auth/sign-up/email")).toHaveLength(0);
  expect(form.querySelector('[role="alert"]')).toBeNull();
  // Focus may not move (Enter pressed in the password field), so the status line reads the message too.
  expect(form.querySelector('[role="status"]')?.textContent).toBe("Use at least 8 characters.");
});

test("name and email sign-up problems stay with their fields and focus the name", async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ token: null });
  }) as typeof fetch;
  await renderAuthForm("signup");

  const form = container?.querySelector("form") as HTMLFormElement;
  const name = form.elements.namedItem("name") as HTMLInputElement;
  const email = form.elements.namedItem("email") as HTMLInputElement;
  const password = form.elements.namedItem("password") as HTMLInputElement;
  await enter(email, "person.example.com");
  await enter(password, "password");
  await submit(form);

  expect(describedText(name)).toBe("Enter your name.");
  expect(describedText(email)).toBe("Enter an email address with an @, like you@company.com.");
  expect(document.activeElement).toBe(name);
  expect(form.querySelector('[role="status"]')?.textContent).toBe(
    "Enter your name. Enter an email address with an @, like you@company.com.",
  );
  expect(requests.filter((request) => request === "/api/auth/sign-up/email")).toHaveLength(0);
});

test("editing an invalid password clears its field message", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ token: null })) as typeof fetch;
  await renderAuthForm("signup");

  const form = container?.querySelector("form") as HTMLFormElement;
  const name = form.elements.namedItem("name") as HTMLInputElement;
  const email = form.elements.namedItem("email") as HTMLInputElement;
  const password = form.elements.namedItem("password") as HTMLInputElement;
  await enter(name, "Person");
  await enter(email, "person@example.com");
  await enter(password, "12345");
  await submit(form);
  expect(describedText(password)).toBe("Use at least 8 characters.");

  await enter(password, "123456");

  expect(password.hasAttribute("aria-invalid")).toBe(false);
  expect(describedText(password)).toBe("At least 8 characters");
  expect(container?.textContent).not.toContain("Use at least 8 characters.");
  expect(form.querySelector('[role="status"]')?.textContent).toBe("");
});

test("valid sign-up fields send exactly one sign-up request", async () => {
  const requests: Array<{ input: string; method?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ input: String(input), method: init?.method });
    return Response.json({ token: null });
  }) as typeof fetch;
  await renderAuthForm("signup");

  const form = container?.querySelector("form") as HTMLFormElement;
  await enter(form.elements.namedItem("name") as HTMLInputElement, "Person");
  await enter(form.elements.namedItem("email") as HTMLInputElement, "person@example.com");
  await enter(form.elements.namedItem("password") as HTMLInputElement, "12345678");
  await submit(form);

  expect(requests.filter((request) => request.input === "/api/auth/sign-up/email" && request.method === "POST")).toHaveLength(1);
  expect(container?.textContent).toContain("Check your email");
});

test("sign-in keeps sending a three-character password", async () => {
  const requests: Array<{ input: string; method?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ input: String(input), method: init?.method });
    return Response.json({ token: "session" });
  }) as typeof fetch;
  await renderAuthForm("signin");

  const form = container?.querySelector("form") as HTMLFormElement;
  await enter(form.elements.namedItem("email") as HTMLInputElement, "person@example.com");
  await enter(form.elements.namedItem("password") as HTMLInputElement, "123");
  await submit(form);

  expect(requests.filter((request) => request.input === "/api/auth/sign-in/email" && request.method === "POST")).toHaveLength(1);
});

test("switching to sign-in and back drops the sign-up field messages", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ token: null })) as typeof fetch;
  await renderAuthForm("signup");

  let form = container?.querySelector("form") as HTMLFormElement;
  await submit(form);
  expect((form.elements.namedItem("name") as HTMLInputElement).getAttribute("aria-invalid")).toBe("true");
  expect(form.querySelector('[role="status"]')?.textContent).not.toBe("");

  const toggle = (text: string) =>
    Array.from(container?.querySelectorAll("button") ?? []).find((button) => button.textContent === text);
  await act(async () => {
    toggle("Already have an account? Sign in")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  form = container?.querySelector("form") as HTMLFormElement;
  expect(form.querySelector('[role="status"]')?.textContent ?? null).toBeNull();
  expect(form.querySelector('[aria-invalid="true"]')?.getAttribute("name") ?? null).toBeNull();

  await act(async () => {
    toggle("New here? Create an account")?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  form = container?.querySelector("form") as HTMLFormElement;
  expect(form.querySelector('[aria-invalid="true"]')?.getAttribute("name") ?? null).toBeNull();
  expect(form.querySelector('[role="status"]')?.textContent).toBe("");
  expect(container?.textContent).not.toContain("Enter your name.");
  expect(container?.textContent).toContain("At least 8 characters");
});

test("editing an invalid email brings back the domain rule", async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL) => Response.json({ token: null })) as typeof fetch;
  await renderAuthForm("signup", { ...OPEN_AUTH_CONFIG, signup: { inviteCode: false, domains: ["acme.com"] } });

  const form = container?.querySelector("form") as HTMLFormElement;
  const email = form.elements.namedItem("email") as HTMLInputElement;
  expect(describedText(email)).toBe("Only @acme.com addresses can sign up.");
  await enter(form.elements.namedItem("name") as HTMLInputElement, "Person");
  await enter(email, "person.acme.com");
  await enter(form.elements.namedItem("password") as HTMLInputElement, "12345678");
  await submit(form);
  expect(describedText(email)).toBe("Enter an email address with an @, like you@company.com.");

  await enter(email, "person@acme.com");
  expect(email.hasAttribute("aria-invalid")).toBe(false);
  expect(describedText(email)).toBe("Only @acme.com addresses can sign up.");
});
