// The sidebar's Cmd/Ctrl+B shortcut, driven through the real SidebarProvider in a live
// DOM: text fields and the document editor keep the key, other targets fold the sidebar.
import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SidebarProvider, useSidebar } = await import("./sidebar");

function Harness() {
  const { state } = useSidebar();
  return (
    <div data-testid="state" data-state={state}>
      <input data-testid="input" />
      <textarea data-testid="textarea" />
      <select data-testid="select" />
      <div data-testid="textbox" role="textbox" />
      <div data-testid="combobox" role="combobox" />
      <div data-testid="editor" contentEditable suppressContentEditableWarning>
        <span data-testid="editor-child">Text</span>
      </div>
      <button data-testid="button" type="button">
        Toggle
      </button>
    </div>
  );
}

const byId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`) as HTMLElement;

function pressBold(target: EventTarget, modifier: "meta" | "ctrl" = "meta") {
  const event = new KeyboardEvent("keydown", {
    key: "b",
    metaKey: modifier === "meta",
    ctrlKey: modifier === "ctrl",
    bubbles: true,
    cancelable: true,
  });
  act(() => target.dispatchEvent(event));
  return event;
}

let cleanup: (() => void) | null = null;

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <SidebarProvider defaultOpen>
        <Harness />
      </SidebarProvider>,
    ),
  );
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
}

function expectExpanded() {
  expect(byId("state").dataset.state).toBe("expanded");
}

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("SidebarProvider keyboard shortcut", () => {
  test("Cmd+B toggles the sidebar from a plain button", () => {
    mount();
    expectExpanded();

    const event = pressBold(byId("button"));

    expect(byId("state").dataset.state).toBe("collapsed");
    expect(event.defaultPrevented).toBe(true);
  });

  test("Ctrl+B toggles the sidebar from a plain button", () => {
    mount();
    expectExpanded();

    const event = pressBold(byId("button"), "ctrl");

    expect(byId("state").dataset.state).toBe("collapsed");
    expect(event.defaultPrevented).toBe(true);
  });

  test("Cmd+B stays with an input", () => {
    mount();

    const event = pressBold(byId("input"));

    expectExpanded();
    expect(event.defaultPrevented).toBe(false);
  });

  test("Ctrl+B stays with an input", () => {
    mount();

    const event = pressBold(byId("input"), "ctrl");

    expectExpanded();
    expect(event.defaultPrevented).toBe(false);
  });

  test("Cmd+B stays with a textarea", () => {
    mount();

    const event = pressBold(byId("textarea"));

    expectExpanded();
    expect(event.defaultPrevented).toBe(false);
  });

  test("Cmd+B toggles from a select like the original sidebar shortcut", () => {
    mount();

    const event = pressBold(byId("select"));

    expect(byId("state").dataset.state).toBe("collapsed");
    expect(event.defaultPrevented).toBe(true);
  });

  test("Cmd+B toggles from a textbox role like the original sidebar shortcut", () => {
    mount();

    const event = pressBold(byId("textbox"));

    expect(byId("state").dataset.state).toBe("collapsed");
    expect(event.defaultPrevented).toBe(true);
  });

  test("Cmd+B toggles from a combobox role like the original sidebar shortcut", () => {
    mount();

    const event = pressBold(byId("combobox"));

    expect(byId("state").dataset.state).toBe("collapsed");
    expect(event.defaultPrevented).toBe(true);
  });

  test("Cmd+B stays with a contentEditable host", () => {
    mount();

    const event = pressBold(byId("editor"));

    expectExpanded();
    expect(event.defaultPrevented).toBe(false);
  });

  test("Cmd+B stays with a child of a contentEditable host", () => {
    mount();

    const event = pressBold(byId("editor-child"));

    expectExpanded();
    expect(event.defaultPrevented).toBe(false);
  });

  test("an already handled Cmd+B leaves the sidebar alone", () => {
    mount();
    const button = byId("button");
    button.addEventListener("keydown", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });

    const event = pressBold(button);

    expectExpanded();
    expect(event.defaultPrevented).toBe(true);
  });
});
