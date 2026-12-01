// The New skill modal mounted under happy-dom with the real skills-api over a
// stubbed fetch. A name conflict stays in the open portal beside the filled
// Name field, and another server failure uses the plain form error.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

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
const { NewSkillModal } = await import("./new-skill-modal");

const originalFetch = globalThis.fetch;
let reply: () => Response;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

function button(label: string, scope: ParentNode = document.body): HTMLButtonElement {
  const match = Array.from(scope.querySelectorAll("button")).find((element) =>
    (element.textContent ?? "").includes(label),
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match as HTMLButtonElement;
}

// Other test files in the same run can leave their own dialogs in
// document.body, so find this one by its title.
function dialog(): HTMLElement | null {
  const titles = ["New skill"];
  return (
    Array.from(document.body.querySelectorAll<HTMLElement>('[role="dialog"]')).find((element) =>
      titles.some((title) => element.querySelector("h2")?.textContent === title),
    ) ?? null
  );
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

async function openAndFill(name: string) {
  await click(button("New skill", container ?? document.body));
  const inputs = dialog()?.querySelectorAll<HTMLInputElement>("input");
  if (!inputs || inputs.length < 2) throw new Error("skill fields did not open");
  await type(inputs[0], name);
  await type(inputs[1], "A useful skill");
}

beforeEach(async () => {
  reply = () => Response.json({ error: "a skill with that name already exists" }, { status: 409 });
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    reply()) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<NewSkillModal onCreated={() => {}} />);
  });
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

describe("NewSkillModal save errors", () => {
  test("a 409 marks Name, keeps its value, stays open, and clears on edit", async () => {
    await openAndFill("Existing skill");
    await click(button("Create skill", dialog() ?? document.body));

    expect(dialog()).not.toBeNull();
    expect(nameField().value).toBe("Existing skill");
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(dialog()?.textContent).toContain("A skill or playbook with this name already exists.");
    expect(dialog()?.textContent).not.toContain("Couldn\u2019t save the skill. Try again.");

    await type(nameField(), "Available skill");
    expect(nameField().getAttribute("aria-invalid")).not.toBe("true");
    expect(dialog()?.textContent).not.toContain(
      "A skill or playbook with this name already exists.",
    );
  });

  test("a non-JSON 502 shows only the plain save error", async () => {
    reply = () => new Response("bad gateway", { status: 502 });
    await openAndFill("New skill name");
    await click(button("Create skill", dialog() ?? document.body));

    expect(dialog()).not.toBeNull();
    expect(nameField().value).toBe("New skill name");
    expect(dialog()?.textContent).toContain("Couldn\u2019t save the skill. Try again.");
    expect(dialog()?.textContent).not.toContain(
      "A skill or playbook with this name already exists.",
    );
  });
});
