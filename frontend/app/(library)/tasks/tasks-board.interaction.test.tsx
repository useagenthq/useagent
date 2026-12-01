import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

mock.module("next/navigation", () => ({
  useRouter: () => ({ replace() {} }),
  usePathname: () => "/tasks",
  useSearchParams: () => new URLSearchParams(),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TasksBoard } = await import("./tasks-board");
type Task = import("./tasks-data").Task;

const task: Task = {
  id: "task-1",
  project_key: "acme/api",
  title: "Check the retry flow",
  body: null,
  status: "todo",
  priority: 0,
  order: 0,
  created_at: "2026-11-29T00:00:00.000Z",
  updated_at: "2026-11-29T00:00:00.000Z",
};

const originalFetch = globalThis.fetch;
let reply: (input: RequestInfo | URL, init?: RequestInit) => Response;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(
  props: { initial?: Task[]; initialError?: boolean; initialProject?: string } = {},
) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <TasksBoard
        initial={props.initial}
        initialError={props.initialError}
        initialProject={props.initialProject}
      />,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(container?.querySelectorAll("button") ?? []).find(
    (candidate) => candidate.textContent === label,
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match;
}

async function click(target: HTMLButtonElement) {
  await act(async () => {
    target.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  reply = () => Response.json({ tasks: [task], next_cursor: null });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    reply(input, init)) as typeof fetch;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  globalThis.fetch = originalFetch;
});

describe("TasksBoard", () => {
  test("Try again after a failed first load keeps the org's projects in the filter", async () => {
    reply = (input) => {
      const url = String(input);
      if (url.includes("/api/projects")) {
        return Response.json({ projects: [{ key: "zeta/app" }] });
      }
      if (url.includes("/api/tasks")) return new Response("", { status: 503 });
      throw new Error(`unexpected request: ${url}`);
    };

    const { default: TasksPage } = await import("./page");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(await TasksPage({ searchParams: Promise.resolve({}) }));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load the task board.",
    );
    expect(container.querySelector("h1")?.nextElementSibling?.textContent).toBe(
      "Things to do for each project. Agents can add tasks here while they work.",
    );
    expect(container.textContent).not.toMatch(/durable|mid-run|session/i);
    expect(container.querySelector('option[value="zeta/app"]')?.textContent).toBe("zeta/app");

    reply = (input) => {
      const url = String(input);
      if (url.includes("/api/tasks")) {
        return Response.json({ tasks: [task], next_cursor: null });
      }
      throw new Error(`unexpected request: ${url}`);
    };
    await click(button("Try again"));

    expect(container.textContent).toContain("Check the retry flow");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('option[value="zeta/app"]')?.textContent).toBe("zeta/app");
  });

  test("a failed load can try again and show tasks without reloading the page", async () => {
    const requests: string[] = [];
    reply = (input) => {
      requests.push(String(input));
      return Response.json({ tasks: [task], next_cursor: null });
    };
    await mount({ initialError: true, initialProject: "acme/api" });

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not load the task board.",
    );
    expect(requests).toHaveLength(0);
    await click(button("Try again"));

    expect(requests).toHaveLength(1);
    const [retryUrl] = requests;
    expect(retryUrl).toContain("project=acme%2Fapi");
    expect(retryUrl).not.toContain("scope=all");
    expect(container?.textContent).toContain("Check the retry flow");
    expect(container?.querySelector('[role="alert"]')).toBeNull();
  });

  test("a failed save says that saving the change failed", async () => {
    reply = () => new Response("", { status: 503 });
    await mount({ initial: [task] });

    const deleteButton = container?.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete task"]',
    );
    expect(deleteButton).not.toBeNull();
    await click(deleteButton as HTMLButtonElement);

    expect(container?.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not save the change.",
    );
  });

  test("shows To do in the column header and status menu", async () => {
    await mount({ initial: [task] });

    expect(
      Array.from(container?.querySelectorAll("h2") ?? []).some(
        (heading) => heading.textContent === "To do",
      ),
    ).toBe(true);
    expect(container?.querySelector('option[value="todo"]')?.textContent).toBe("To do");
  });
});
