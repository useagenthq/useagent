// Branch requests stay attached to their repositories while the selection changes.
// RepoBranchBar is mounted under happy-dom with controlled fetch promises so the
// race can resolve in the order that exposed the missing branches.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { StrictMode } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { RepoBranchBar } = await import("./repo-branch-bar");
type RepoItem = import("./repo-multi-picker").RepoItem;

const ALPHA: RepoItem = {
  full_name: "acme/alpha",
  name: "alpha",
  default_branch: "main",
};
const BETA: RepoItem = {
  full_name: "acme/beta",
  name: "beta",
  default_branch: "trunk",
};
const ALPHA_URL = "/api/repos/acme/alpha/branches";
const BETA_URL = "/api/repos/acme/beta/branches";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

const originalFetch = globalThis.fetch;
let requested: string[] = [];
let responses: Record<string, ReturnType<typeof deferred<Response>>> = {};
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  requested = [];
  responses = {
    [ALPHA_URL]: deferred<Response>(),
    [BETA_URL]: deferred<Response>(),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    const response = responses[url];
    return response ? response.promise : new Response("{}", { status: 404 });
  }) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
});

async function render(repos: RepoItem[]) {
  await act(async () => {
    root?.render(<RepoBranchBar repos={repos} value={{}} onChange={() => {}} />);
  });
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openPicker(repoName: string) {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-label="Branch for ${repoName}"]`,
  );
  if (!trigger) throw new Error(`no branch picker for ${repoName}`);
  await act(async () => {
    trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

// The options of one repo's open picker: its popover carries the picker's label.
function visibleOptions(repoName: string) {
  const popover = document.querySelector(`[aria-label="Branch for ${repoName}"]:not(button)`);
  if (!popover) throw new Error(`no open branch picker for ${repoName}`);
  return Array.from(popover.querySelectorAll("[cmdk-item]"), (item) => item.textContent ?? "");
}

describe("repository branch loading", () => {
  test("keeps each in-flight request when another repository is selected", async () => {
    await render([ALPHA]);
    await render([ALPHA, BETA]);

    expect(requested).toEqual([ALPHA_URL, BETA_URL]);

    responses[ALPHA_URL]?.resolve(Response.json({ branches: ["main", "alpha-feature"] }));
    responses[BETA_URL]?.resolve(Response.json({ branches: ["trunk", "beta-release"] }));
    await flush();

    await openPicker("alpha");
    expect(visibleOptions("alpha")).toEqual(["main", "alpha-feature"]);

    await openPicker("beta");
    expect(visibleOptions("beta")).toEqual(["trunk", "beta-release"]);
    expect(requested.filter((url) => url === ALPHA_URL)).toHaveLength(1);
    expect(requested.filter((url) => url === BETA_URL)).toHaveLength(1);
  });

  test("loads branches after the StrictMode remount cycle", async () => {
    await act(async () => {
      root?.render(
        <StrictMode>
          <RepoBranchBar repos={[ALPHA]} value={{}} onChange={() => {}} />
        </StrictMode>,
      );
    });

    responses[ALPHA_URL]?.resolve(Response.json({ branches: ["main", "alpha-feature"] }));
    await flush();

    await openPicker("alpha");
    expect(visibleOptions("alpha")).toEqual(["main", "alpha-feature"]);
    expect(requested.filter((url) => url === ALPHA_URL)).toHaveLength(1);
  });
});
