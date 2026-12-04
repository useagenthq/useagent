import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PromptInput, PromptInputTextarea } = await import("./prompt-input");

let cleanup: (() => void) | null = null;

function mount(onSubmit: () => void): HTMLTextAreaElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <PromptInput onSubmit={onSubmit}>
        <PromptInputTextarea aria-label="Message" />
      </PromptInput>,
    ),
  );
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  const textarea = host.querySelector("textarea");
  if (!textarea) throw new Error("message textarea did not render");
  return textarea;
}

function pressEnter(target: HTMLElement, options: Partial<KeyboardEventInit> = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    ...options,
  });
  act(() => target.dispatchEvent(event));
  return event;
}

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe("prompt input send shortcut", () => {
  test("Enter sends and keeps the key out of the textarea", () => {
    let submissions = 0;
    const event = pressEnter(mount(() => submissions++));
    expect(submissions).toBe(1);
    expect(event.defaultPrevented).toBe(true);
  });

  test("Control plus Enter preserves the existing send behavior", () => {
    let submissions = 0;
    pressEnter(
      mount(() => submissions++),
      { ctrlKey: true },
    );
    expect(submissions).toBe(1);
  });

  test("Shift plus Enter stays available for a new line", () => {
    let submissions = 0;
    const event = pressEnter(
      mount(() => submissions++),
      { shiftKey: true },
    );
    expect(submissions).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });

  test("Enter during IME composition does not send", () => {
    let submissions = 0;
    const event = pressEnter(
      mount(() => submissions++),
      { isComposing: true },
    );
    expect(submissions).toBe(0);
    expect(event.defaultPrevented).toBe(false);
  });
});
