// Mounts the three copy consumers that predate the shared clipboard hook and
// verifies their visible feedback and the one body-level polite announcement.
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MotionGlobalConfig } = await import("motion/react");
const originalSkipAnimations = MotionGlobalConfig.skipAnimations;
MotionGlobalConfig.skipAnimations = true;
const { MessageCopyButton } = await import("@/components/agent-ui/message");
const { StreamingText } = await import("@/components/ai/streaming-text");
const { ApiKeysCard } = await import("@/app/(workspace)/settings/api-keys-card");

const SECRET = "uak_secret-value-only-used-for-the-clipboard";
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

function setClipboard(value: Pick<Clipboard, "writeText"> | undefined) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

function required<T extends Element>(selector: string, parent: ParentNode = container ?? document) {
  const element = parent.querySelector<T>(selector);
  expect(element).not.toBeNull();
  if (!element) throw new Error(`Expected element: ${selector}`);
  return element;
}

function buttonWithText(text: string) {
  const button = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
    (candidate) => candidate.textContent === text,
  );
  expect(button).not.toBeUndefined();
  if (!button) throw new Error(`Expected button text: ${text}`);
  return button;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  await flush();
}

function statusRegion() {
  const regions = document.body.querySelectorAll<HTMLElement>("[data-copy-status]");
  expect(regions.length).toBe(1);
  return regions.item(0);
}

async function clickAndAnnounce(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
}

function stubApiKeys() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path !== "/api/api-keys") return new Response("not found", { status: 404 });
    if ((init?.method ?? "GET") === "POST") {
      return Response.json({
        id: "key-1",
        name: "Laptop",
        prefix: "uak_secret-v",
        key: SECRET,
        createdAt: "2026-12-08T00:00:00.000Z",
        lastUsedAt: null,
        revokedAt: null,
      });
    }
    return Response.json({ keys: [] });
  }) as typeof fetch;
}

async function revealApiKey() {
  const input = required<HTMLInputElement>('input[aria-label="API key name"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(
      input,
      "Laptop",
    );
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const create = required<HTMLButtonElement>('button[type="submit"]');
  await act(async () => create.click());
  await flush();
  expect(container?.textContent).toContain("Store it now, it is not shown again.");
}

type CopyConsumer = {
  name: string;
  copiedText: string;
  mount: () => Promise<void>;
  button: () => HTMLButtonElement;
  expectCopied: () => void;
  expectFailed: () => void;
  expectStableName: () => void;
};

const consumers: CopyConsumer[] = [
  {
    name: "agent message",
    copiedText: "Message to copy",
    mount: () => mount(<MessageCopyButton value="Message to copy" />),
    button: () => required('button[aria-label="Copy message"]'),
    expectCopied: () => {
      expect(required<HTMLButtonElement>("button").textContent).toBe("Copied");
      expect(required("button .text-lime-600 svg")).toBeInstanceOf(SVGElement);
    },
    expectFailed: () => {
      expect(required<HTMLButtonElement>("button").textContent).toBe("Couldn't copy");
      expect(required("button .text-text-error-primary svg")).toBeInstanceOf(SVGElement);
    },
    expectStableName: () =>
      expect(required<HTMLButtonElement>("button").getAttribute("aria-label")).toBe("Copy message"),
  },
  {
    name: "streaming answer",
    copiedText: "Streamed answer",
    mount: () => mount(<StreamingText text="Streamed answer" />),
    button: () => required('button[aria-label="Copy"]'),
    expectCopied: () => {
      const button = required<HTMLButtonElement>('button[aria-label="Copy"]');
      expect(button.hasAttribute("aria-pressed")).toBe(false);
      expect(button.classList.contains("text-text-primary")).toBe(true);
    },
    expectFailed: () => {
      const button = required<HTMLButtonElement>('button[aria-label="Copy"]');
      expect(button.hasAttribute("aria-pressed")).toBe(false);
      expect(
        required<SVGElement>("svg", button).classList.contains("text-text-error-primary"),
      ).toBe(true);
    },
    expectStableName: () => {
      const button = required<HTMLButtonElement>('button[aria-label="Copy"]');
      expect(button.getAttribute("aria-label")).toBe("Copy");
      expect(button.hasAttribute("aria-pressed")).toBe(false);
    },
  },
  {
    name: "API key",
    copiedText: SECRET,
    mount: async () => {
      stubApiKeys();
      await mount(<ApiKeysCard />);
      await revealApiKey();
    },
    button: () => required('button[aria-label="Copy API key"]'),
    expectCopied: () => expect(buttonWithText("Copied")).toBeInstanceOf(HTMLButtonElement),
    expectFailed: () => {
      expect(
        buttonWithText("Couldn't copy").classList.contains("[&_svg]:text-text-error-primary"),
      ).toBe(true);
    },
    expectStableName: () =>
      expect(
        required<HTMLButtonElement>('button[aria-label="Copy API key"]').getAttribute("aria-label"),
      ).toBe("Copy API key"),
  },
];

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  globalThis.fetch = originalFetch;
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  mock.restore();
});

afterAll(() => {
  MotionGlobalConfig.skipAnimations = originalSkipAnimations;
});

describe("copy consumers use shared feedback", () => {
  for (const consumer of consumers) {
    test(`${consumer.name} shows and announces success`, async () => {
      const writeText = mock(async (_text: string) => {});
      setClipboard({ writeText });
      await consumer.mount();

      await clickAndAnnounce(consumer.button());

      expect(writeText.mock.calls.map(([text]) => text)).toEqual([consumer.copiedText]);
      consumer.expectCopied();
      consumer.expectStableName();
      expect(statusRegion().textContent).toBe("Copied");
      expect(statusRegion().textContent).not.toContain(SECRET);
    });

    test(`${consumer.name} shows and announces a rejected write`, async () => {
      const writeText = mock(async (_text: string) => {
        throw new Error("denied");
      });
      setClipboard({ writeText });
      await consumer.mount();

      await clickAndAnnounce(consumer.button());

      expect(writeText.mock.calls.map(([text]) => text)).toEqual([consumer.copiedText]);
      consumer.expectFailed();
      consumer.expectStableName();
      expect(statusRegion().textContent).toBe("Couldn't copy");
      expect(statusRegion().textContent).not.toContain(SECRET);
    });

    test(`${consumer.name} shows and announces a missing Clipboard API`, async () => {
      setClipboard(undefined);
      await consumer.mount();

      await clickAndAnnounce(consumer.button());

      consumer.expectFailed();
      consumer.expectStableName();
      expect(statusRegion().textContent).toBe("Couldn't copy");
      expect(statusRegion().textContent).not.toContain(SECRET);
    });
  }
});
