// Mounts the real copy controls in happy-dom so clipboard outcomes, visible
// feedback, and the single body-level polite region are covered together.
import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CopyButton } = await import("@/components/ai/code-block");
const { MessageCopyButton } = await import("./message-copy-button");

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalConsoleError = console.error;

function setClipboard(value: Pick<Clipboard, "writeText"> | undefined) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
}

function required<T extends Element>(selector: string, parent: ParentNode = container ?? document) {
  const element = parent.querySelector<T>(selector);
  expect(element).not.toBeNull();
  if (!element) throw new Error(`Expected element: ${selector}`);
  return element;
}

function statusRegion() {
  const regions = document.body.querySelectorAll<HTMLElement>("[data-copy-status]");
  expect(regions.length).toBe(1);
  const region = regions.item(0);
  expect(region).toBeInstanceOf(HTMLElement);
  return region;
}

async function clickAndFlush(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function afterAnnouncementFrame() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

async function afterReset(resetAfterMs: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, resetAfterMs + 50));
  });
}

async function afterTooltipDelay() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
  });
}

type Control = {
  name: string;
  text: string;
  resetAfterMs: number;
  element: () => ReactElement;
  button: () => HTMLButtonElement;
  expectCopied: () => void;
  expectFailed: () => void;
  expectIdle: () => void;
};

const controls: Control[] = [
  {
    name: "message copy",
    text: "Settled answer",
    resetAfterMs: 1000,
    element: () => <MessageCopyButton text="Settled answer" />,
    button: () => required('[data-session-ui="message-copy-button"]'),
    expectCopied: () =>
      expect(required<SVGElement>('[data-session-ui="message-copy-button"] svg').classList.contains("text-lime-600")).toBe(true),
    expectFailed: () =>
      expect(
        required<SVGElement>('[data-session-ui="message-copy-button"] svg').classList.contains("text-text-error-primary"),
      ).toBe(true),
    expectIdle: () => {
      const icon = required<SVGElement>('[data-session-ui="message-copy-button"] svg');
      expect(icon.classList.contains("text-lime-600")).toBe(false);
      expect(icon.classList.contains("text-text-error-primary")).toBe(false);
    },
  },
  {
    name: "code copy",
    text: "const answer = 42;",
    resetAfterMs: 1400,
    element: () => <CopyButton code="const answer = 42;" />,
    button: () => required('button[aria-label="Copy code"]'),
    expectCopied: () => expect(required<HTMLButtonElement>('button[aria-label="Copy code"]').textContent).toBe("Copied"),
    expectFailed: () => expect(required<HTMLButtonElement>('button[aria-label="Copy code"]').textContent).toBe("Couldn't copy"),
    expectIdle: () => expect(required<HTMLButtonElement>('button[aria-label="Copy code"]').textContent).toBe("Copy"),
  },
];

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  console.error = originalConsoleError;
  mock.restore();
});

describe("shared copy feedback", () => {
  test("both controls share one body region outside buttons and alerts, removed after unmount", () => {
    setClipboard(undefined);
    mount(
      <>
        <div role="alert">
          <MessageCopyButton text="Failed run reason" label="Copy error" />
        </div>
        <CopyButton code="const answer = 42;" />
      </>,
    );

    const message = required<HTMLButtonElement>('[data-session-ui="message-copy-button"]');
    const code = required<HTMLButtonElement>('button[aria-label="Copy code"]');
    const alert = required<HTMLElement>('[role="alert"]');
    const region = statusRegion();
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.classList.contains("sr-only")).toBe(true);
    expect(region.textContent).toBe("");
    expect(region.closest("button")).toBeNull();
    expect(region.closest('[role="alert"]')).toBeNull();
    expect(message.contains(region)).toBe(false);
    expect(code.contains(region)).toBe(false);
    expect(alert.contains(region)).toBe(false);

    act(() => root?.unmount());
    root = null;
    expect(document.body.querySelector("[data-copy-status]")).toBeNull();
  });

  test("message copy tooltip follows idle, copied, and failed states", async () => {
    let call = 0;
    const writeText = mock(async (_text: string) => {
      call += 1;
      if (call === 2) throw new Error("denied");
    });
    setClipboard({ writeText });
    mount(<MessageCopyButton text="Settled answer" />);
    const button = required<HTMLButtonElement>('[data-session-ui="message-copy-button"]');

    act(() => button.focus());
    await afterTooltipDelay();
    const tooltip = required<HTMLElement>('[role="tooltip"]', document.body);
    expect(tooltip.textContent).toBe("Copy to clipboard");

    await clickAndFlush(button);
    expect(tooltip.textContent).toBe("Copied");

    await clickAndFlush(button);
    expect(tooltip.textContent).toBe("Couldn't copy");
    expect(writeText.mock.calls.map(([text]) => text)).toEqual(["Settled answer", "Settled answer"]);
  });

  for (const control of controls) {
    test(`${control.name} announces success, stays enabled, and clears on reset`, async () => {
      const writeText = mock(async (_text: string) => {});
      setClipboard({ writeText });
      mount(control.element());
      const button = control.button();
      expect(statusRegion().textContent).toBe("");

      await clickAndFlush(button);
      await afterAnnouncementFrame();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls.map(([text]) => text)).toEqual([control.text]);
      expect(button.disabled).toBe(false);
      control.expectCopied();
      expect(statusRegion().textContent).toBe("Copied");

      await afterReset(control.resetAfterMs);
      control.expectIdle();
      expect(statusRegion().textContent).toBe("");
    });

    test(`${control.name} announces rejection and shows failure`, async () => {
      const writeText = mock(async (_text: string) => {
        throw new Error("denied");
      });
      setClipboard({ writeText });
      mount(control.element());
      const button = control.button();

      await clickAndFlush(button);
      await afterAnnouncementFrame();

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls.map(([text]) => text)).toEqual([control.text]);
      expect(button.disabled).toBe(false);
      control.expectFailed();
      expect(statusRegion().textContent).toBe("Couldn't copy");
    });

    test(`${control.name} announces a missing Clipboard API and shows failure`, async () => {
      setClipboard(undefined);
      mount(control.element());
      const button = control.button();

      await clickAndFlush(button);
      await afterAnnouncementFrame();

      expect(button.disabled).toBe(false);
      control.expectFailed();
      expect(statusRegion().textContent).toBe("Couldn't copy");
    });

    test(`${control.name} ignores a stale first attempt that settles last`, async () => {
      let rejectFirst: ((reason?: unknown) => void) | undefined;
      let call = 0;
      const writeText = mock((_text: string) => {
        call += 1;
        if (call === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve();
      });
      setClipboard({ writeText });
      mount(control.element());
      const button = control.button();

      await clickAndFlush(button);
      await clickAndFlush(button);
      await afterAnnouncementFrame();
      control.expectCopied();
      expect(statusRegion().textContent).toBe("Copied");

      await act(async () => {
        if (!rejectFirst) throw new Error("First clipboard promise was not created");
        rejectFirst(new Error("late rejection"));
        await Promise.resolve();
        await Promise.resolve();
      });
      await afterAnnouncementFrame();

      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText.mock.calls.map(([text]) => text)).toEqual([control.text, control.text]);
      control.expectCopied();
      expect(statusRegion().textContent).toBe("Copied");
    });
  }

  test("a repeated code copy does not flash idle while the second write is pending", async () => {
    let resolveSecond: (() => void) | undefined;
    let call = 0;
    const writeText = mock((_text: string) => {
      call += 1;
      if (call === 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
    });
    setClipboard({ writeText });
    mount(<CopyButton code="const answer = 42;" />);
    const button = required<HTMLButtonElement>('button[aria-label="Copy code"]');

    await clickAndFlush(button);
    await afterAnnouncementFrame();
    expect(button.textContent).toBe("Copied");

    await clickAndFlush(button);
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText.mock.calls.map(([text]) => text)).toEqual(["const answer = 42;", "const answer = 42;"]);
    expect(button.textContent).toBe("Copied");

    await act(async () => {
      if (!resolveSecond) throw new Error("Second clipboard promise was not created");
      resolveSecond();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusRegion().textContent).toBe("");
    await afterAnnouncementFrame();
    expect(button.textContent).toBe("Copied");
    expect(statusRegion().textContent).toBe("Copied");
  });

  test("settling a clipboard request after unmount does not update or warn", async () => {
    let resolveWrite: (() => void) | undefined;
    const writeText = mock(
      (_text: string) =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const error = mock(() => {});
    console.error = error;
    setClipboard({ writeText });
    mount(<MessageCopyButton text="Settled answer" />);

    const button = required<HTMLButtonElement>('[data-session-ui="message-copy-button"]');
    await clickAndFlush(button);
    act(() => root?.unmount());
    root = null;
    expect(document.body.querySelector("[data-copy-status]")).toBeNull();
    await act(async () => {
      if (!resolveWrite) throw new Error("Clipboard promise was not created");
      resolveWrite();
      await Promise.resolve();
      await Promise.resolve();
    });

    console.error = originalConsoleError;
    expect(error).not.toHaveBeenCalled();
  });
});
