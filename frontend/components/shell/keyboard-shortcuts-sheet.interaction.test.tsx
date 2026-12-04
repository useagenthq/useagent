import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof window.matchMedia !== "function") {
  window.matchMedia = (media: string) =>
    ({
      matches: false,
      media,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { KeyboardShortcutsSheet } = await import("./keyboard-shortcuts-sheet");
const { isTypingTarget, KEYBOARD_SHORTCUTS } = await import("./keyboard-shortcuts");

let cleanup: (() => void) | null = null;
let looseNodes: HTMLElement[] = [];

function append<T extends HTMLElement>(node: T): T {
  document.body.append(node);
  looseNodes.push(node);
  return node;
}

function mount(extra?: HTMLElement, platform = "Win32") {
  Object.defineProperty(navigator, "platform", {
    value: platform,
    configurable: true,
  });
  const host = document.createElement("div");
  document.body.append(host);
  if (extra) document.body.append(extra);
  const root = createRoot(host);
  act(() => root.render(<KeyboardShortcutsSheet />));
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
    extra?.remove();
  };
}

function pressQuestion(
  target: EventTarget,
  options: Partial<KeyboardEventInit> = {},
  preventFirst = false,
) {
  const event = new KeyboardEvent("keydown", {
    key: "?",
    bubbles: true,
    cancelable: true,
    ...options,
  });
  if (preventFirst) event.preventDefault();
  act(() => target.dispatchEvent(event));
  return event;
}

async function pressQuestionAndFlush(
  target: EventTarget,
  options: Partial<KeyboardEventInit> = {},
) {
  const event = new KeyboardEvent("keydown", {
    key: "?",
    bubbles: true,
    cancelable: true,
    ...options,
  });
  await act(async () => {
    target.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return event;
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

afterEach(() => {
  cleanup?.();
  cleanup = null;
  for (const node of looseNodes) node.remove();
  looseNodes = [];
});

describe("keyboard shortcuts sheet", () => {
  test("question mark opens the named dialog with every shortcut and Control key caps", async () => {
    mount();
    const event = await pressQuestionAndFlush(document.body, { shiftKey: true });
    const openDialog = dialog();

    expect(event.defaultPrevented).toBe(true);
    expect(openDialog).not.toBeNull();
    const titleId = openDialog?.getAttribute("aria-labelledby");
    expect(titleId ? document.getElementById(titleId)?.textContent : null).toBe(
      "Keyboard shortcuts",
    );
    for (const text of [
      "Show keyboard shortcuts",
      "Send a message",
      "Search threads and pages",
      "Show or hide the sidebar",
      "Switch run location in the desktop app",
      "Approve the focused approval",
      "Reject the focused approval",
      "Save a review comment",
      "Cancel a review comment",
      "Choose a single-choice answer",
      "Bring back the conversation from an expanded panel",
    ]) {
      expect(openDialog?.textContent).toContain(text);
    }
    expect(openDialog?.querySelectorAll("[data-shortcut-id]")).toHaveLength(11);
    for (const shortcut of KEYBOARD_SHORTCUTS) {
      expect(openDialog?.querySelector(`[data-shortcut-id="${shortcut.id}"]`)).not.toBeNull();
    }
    expect(openDialog?.querySelectorAll("h3")).toHaveLength(6);
    expect(openDialog?.textContent).toContain("Ctrl");
    expect(openDialog?.textContent).toContain("K");
    expect(openDialog?.textContent).toContain("Control K");
    expect(openDialog?.textContent).toContain("Question mark");
    expect(openDialog?.textContent).toContain("Apostrophe");
    expect(openDialog?.textContent).toContain("Enter");
    expect(openDialog?.textContent).toContain("Escape");
    expect(openDialog?.textContent).toContain("1-9");
    expect(openDialog?.querySelector('button[aria-label="Close"]')).not.toBeNull();
    const descriptionId = openDialog?.getAttribute("aria-describedby");
    expect(descriptionId ? document.getElementById(descriptionId)?.textContent?.trim() : null).toBe(
      "Keys you can press anywhere in UseAgent, grouped by area.",
    );
  });

  test("opening the dialog does not report a missing Radix description", async () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      mount();
      await pressQuestionAndFlush(document.body);
    } finally {
      console.warn = originalWarn;
      console.error = originalError;
    }
    expect([...warnings, ...errors].some((message) => message.includes("Missing `Description`"))).toBe(
      false,
    );
  });

  test("macOS shows Command as an accessible name and the Command symbol as a key cap", async () => {
    mount(undefined, "MacIntel");
    await pressQuestionAndFlush(document.body);
    expect(dialog()?.textContent).toContain("Command K");
    expect(dialog()?.textContent).toContain("⌘");
  });

  test("Escape closes the dialog", async () => {
    mount();
    const opener = append(document.createElement("button"));
    opener.focus();
    await pressQuestionAndFlush(opener);
    expect(dialog()?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(dialog()).toBeNull();
  });

  test("question mark in an input does not open the dialog", () => {
    mount();
    const input = append(document.createElement("input"));
    pressQuestion(input);
    expect(dialog()).toBeNull();
  });

  test("question mark in a textarea does not open the dialog", () => {
    mount();
    const textarea = append(document.createElement("textarea"));
    pressQuestion(textarea);
    expect(dialog()).toBeNull();
  });

  test("typing target detection includes selects, editor descendants, textboxes and comboboxes", () => {
    const select = document.createElement("select");
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    const editorChild = document.createElement("span");
    editor.append(editorChild);
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    const combobox = document.createElement("div");
    combobox.setAttribute("role", "combobox");

    expect(isTypingTarget(select)).toBe(true);
    expect(isTypingTarget(editorChild)).toBe(true);
    expect(isTypingTarget(textbox)).toBe(true);
    expect(isTypingTarget(combobox)).toBe(true);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  test("Control plus question mark does not open the dialog", () => {
    mount();
    pressQuestion(document.body, { ctrlKey: true });
    expect(dialog()).toBeNull();
  });

  test("Command plus question mark does not open the dialog", () => {
    mount();
    pressQuestion(document.body, { metaKey: true });
    expect(dialog()).toBeNull();
  });

  test("an alternate-modified question mark does not open the dialog", () => {
    mount();
    pressQuestion(document.body, { altKey: true });
    expect(dialog()).toBeNull();
  });

  test("a default-prevented question mark does not open the dialog", () => {
    mount();
    pressQuestion(document.body, {}, true);
    expect(dialog()).toBeNull();
  });

  test("a question mark during IME composition does not open the dialog", () => {
    mount();
    pressQuestion(document.body, { isComposing: true });
    expect(dialog()).toBeNull();
  });

  test("a held question mark leaves one open dialog", async () => {
    mount();
    await pressQuestionAndFlush(document.body);
    const focused = document.activeElement ?? document.body;
    await pressQuestionAndFlush(focused, { repeat: true });
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  for (const role of ["dialog", "alertdialog", "menu", "listbox"] as const) {
    test(`focus inside an open ${role} keeps the shortcuts sheet closed`, () => {
      const existing = document.createElement("div");
      existing.setAttribute("role", role);
      const button = document.createElement("button");
      existing.append(button);
      mount(existing);
      pressQuestion(button);
      expect(document.body.textContent).not.toContain("Keyboard shortcuts");
    });
  }
});
