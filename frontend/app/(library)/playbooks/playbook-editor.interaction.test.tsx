// The playbook editor mounted in its modal portal under happy-dom with the real
// skills-api over a stubbed fetch. Create and rename conflicts stay beside the
// filled Name field, while another server failure uses the plain form error.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Skill } from "@/app/(library)/skills/skills-data";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act } = React;
// Radix picks its layout effect once, when it is first loaded. A test file that
// renders on the server can load it before happy-dom exists, and then the
// dialog portal never mounts. Use React's own layout effect, as Radix does when
// a DOM is present.
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect: React.useLayoutEffect }));
const { createRoot } = await import("react-dom/client");
const { PlaybookEditor } = await import("./playbook-editor");

const originalFetch = globalThis.fetch;
let calls: { path: string; method: string | undefined }[] = [];
let reply: () => Response;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

const editingPlaybook: Skill = {
  id: "playbook-1",
  name: "Original playbook",
  kind: "playbook",
  description: "Original description",
  tags: [],
  sections: { overview: [], procedure: [], verify: [] },
  version: 1,
  sourceRepo: null,
  sourcePath: null,
  sourceSha: null,
  usageCount: 0,
};

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// Other test files in the same run can leave their own dialogs in
// document.body, so find this one by its title.
function dialog(): HTMLElement | null {
  const titles = ["New playbook", "Edit playbook"];
  return (
    Array.from(document.body.querySelectorAll<HTMLElement>('[role="dialog"]')).find((element) =>
      titles.some((title) => element.querySelector("h2")?.textContent === title),
    ) ?? null
  );
}

function button(label: string): HTMLButtonElement {
  const match = Array.from(dialog()?.querySelectorAll("button") ?? []).find((element) =>
    (element.textContent ?? "").includes(label),
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match as HTMLButtonElement;
}

function nameField(): HTMLInputElement {
  const input = dialog()?.querySelector<HTMLInputElement>("input");
  if (!input) throw new Error("no Name input");
  return input;
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      value,
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function save(label: string) {
  await act(async () => {
    button(label).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function mount(editing: Skill | null) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <PlaybookEditor open={true} editing={editing} onOpenChange={() => {}} onSaved={() => {}} />,
    );
  });
  await flush();
}

beforeEach(() => {
  calls = [];
  reply = () => Response.json({ error: "a skill with that name already exists" }, { status: 409 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(input), method: init?.method });
    return reply();
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe("PlaybookEditor save errors", () => {
  test("a create conflict stays under Name and clears when Name changes", async () => {
    await mount(null);
    const inputs = dialog()?.querySelectorAll<HTMLInputElement>("input");
    if (!inputs || inputs.length < 2) throw new Error("playbook fields did not open");
    await type(inputs[0], "Existing playbook");
    await type(inputs[1], "A useful playbook");
    await save("Create playbook");

    expect(dialog()).not.toBeNull();
    expect(nameField().value).toBe("Existing playbook");
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(dialog()?.textContent).toContain("A skill or playbook with this name already exists.");
    expect(dialog()?.textContent).not.toContain("Couldn\u2019t save the playbook. Try again.");

    await type(nameField(), "Available playbook");
    expect(dialog()?.textContent).not.toContain(
      "A skill or playbook with this name already exists.",
    );
  });

  test("renaming uses PATCH and keeps the conflicting name in the open dialog", async () => {
    await mount(editingPlaybook);
    await type(nameField(), "Existing playbook");
    await save("Save version");

    expect(calls).toEqual([{ path: "/api/skills/playbook-1", method: "PATCH" }]);
    expect(dialog()).not.toBeNull();
    expect(nameField().value).toBe("Existing playbook");
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(dialog()?.textContent).toContain("A skill or playbook with this name already exists.");
  });

  test("a 500 shows only the plain playbook save error", async () => {
    reply = () => Response.json({ error: "database unavailable" }, { status: 500 });
    await mount(editingPlaybook);
    await type(nameField(), "Still filled");
    await save("Save version");

    expect(dialog()).not.toBeNull();
    expect(nameField().value).toBe("Still filled");
    expect(dialog()?.textContent).toContain("Couldn\u2019t save the playbook. Try again.");
    expect(dialog()?.textContent).not.toContain(
      "A skill or playbook with this name already exists.",
    );
  });
});
