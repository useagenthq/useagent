// Mounts the reusable agent UI copy controls in happy-dom so their visible
// feedback and shared clipboard announcement are covered together.
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createElement, type ReactElement } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalMatchMedia = window.matchMedia;
window.matchMedia = ((query: string) => ({
  matches: query.includes("prefers-reduced-motion"),
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const originalAnimate = Element.prototype.animate;
Element.prototype.animate = (() => {
  const animation = {
    currentTime: 0,
    startTime: 0,
    playbackRate: 1,
    playState: "running",
    effect: { getComputedTiming: () => ({ duration: 0 }) },
    onfinish: null as (() => void) | null,
    play() {
      animation.playState = "running";
    },
    pause() {
      animation.playState = "paused";
    },
    finish() {
      animation.playState = "finished";
      animation.onfinish?.();
    },
    cancel() {
      animation.playState = "idle";
    },
    commitStyles() {},
  };
  return animation as unknown as Animation;
}) as typeof Element.prototype.animate;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CodeBlockPanel } = await import("@/components/agent-ui/code-block");
const { FileDiffPanel } = await import("@/components/agent-ui/file-diff");
const { MessageBubble } = await import("@/components/agent-ui/message-bubble");
const { StreamingResponsePanel } = await import("@/components/agent-ui/streaming-response");
const { ToolResultPanel, ToolResultOutput } = await import("@/components/agent-ui/tool-result");

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function setClipboard(value: Pick<Clipboard, "writeText"> | undefined) {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

function mount(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
}

function render(element: ReactElement) {
  act(() => root?.render(element));
}

function required<T extends Element>(selector: string, parent: ParentNode = container ?? document) {
  const element = parent.querySelector<T>(selector);
  expect(element).not.toBeNull();
  if (!element) throw new Error(`Expected element: ${selector}`);
  return element;
}

async function clickAndAnnounce(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 110));
  });
}

type Consumer = {
  name: string;
  text: string;
  label: string;
  element: (onCopy?: () => void | Promise<void>) => ReactElement;
  withoutCopy: ReactElement;
};

const consumers: Consumer[] = [
  {
    name: "code block",
    text: "const answer = 42;",
    label: "Copy code",
    element: (onCopy) => <CodeBlockPanel code="const answer = 42;" onCopy={onCopy} />,
    withoutCopy: <CodeBlockPanel code="const answer = 42;" copyable={false} />,
  },
  {
    name: "tool result",
    text: "tool output",
    label: "Copy result",
    element: (onCopy) => (
      <ToolResultPanel
        tool="shell"
        title="Run command"
        status="success"
        collapseOnComplete={false}
        copyText="tool output"
        onCopy={onCopy}
      >
        <ToolResultOutput>tool output</ToolResultOutput>
      </ToolResultPanel>
    ),
    withoutCopy: (
      <ToolResultPanel tool="shell" title="Run command" status="success" collapseOnComplete={false}>
        <ToolResultOutput>tool output</ToolResultOutput>
      </ToolResultPanel>
    ),
  },
  {
    name: "file diff",
    text: "+new line",
    label: "Copy diff",
    element: (onCopy) => (
      <FileDiffPanel
        file="answer.ts"
        lines={[{ id: "added-line", type: "added", content: "new line" }]}
        status="complete"
        collapseOnComplete={false}
        copyText="+new line"
        onCopy={onCopy}
      />
    ),
    withoutCopy: (
      <FileDiffPanel
        file="answer.ts"
        lines={[{ id: "added-line", type: "added", content: "new line" }]}
        status="complete"
        collapseOnComplete={false}
      />
    ),
  },
  {
    name: "streaming response",
    text: "Settled response",
    label: "Copy response",
    element: (onCopy) => (
      <StreamingResponsePanel status="complete" copyText="Settled response" onCopy={onCopy}>
        Settled response
      </StreamingResponsePanel>
    ),
    withoutCopy: (
      <StreamingResponsePanel status="complete">Settled response</StreamingResponsePanel>
    ),
  },
];

afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  mock.restore();
});

afterAll(() => {
  window.matchMedia = originalMatchMedia;
  Element.prototype.animate = originalAnimate;
});

describe("agent UI copy feedback", () => {
  test("message bubble without onCopy has no copy control or status region", () => {
    mount(createElement(MessageBubble, { role: "assistant", children: "Answer" }));

    expect(container?.querySelector('button[aria-label="Copy"]')).toBeNull();
    expect(document.body.querySelector("[data-copy-status]")).toBeNull();
  });

  for (const consumer of consumers) {
    test(`${consumer.name} mounts copy status only with its copy control`, () => {
      mount(consumer.withoutCopy);
      expect(document.body.querySelector("[data-copy-status]")).toBeNull();

      render(consumer.element());

      expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe("");
    });

    test(`${consumer.name} shows and announces success`, async () => {
      const writeText = mock(async (_text: string) => {});
      setClipboard({ writeText });
      mount(consumer.element());
      const button = required<HTMLButtonElement>(`button[aria-label="${consumer.label}"]`);

      await clickAndAnnounce(button);

      expect(writeText.mock.calls.map(([text]) => text)).toEqual([consumer.text]);
      expect(button.getAttribute("aria-label")).toBe(consumer.label);
      expect(button.getAttribute("title")).toBe("Copied");
      expect(required<SVGElement>("svg", button).classList.contains("text-lime-600")).toBe(true);
      expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe("Copied");
    });

    test(`${consumer.name} shows and announces a rejected clipboard write`, async () => {
      const writeText = mock(async (_text: string) => {
        throw new Error("denied");
      });
      setClipboard({ writeText });
      mount(consumer.element());
      const button = required<HTMLButtonElement>(`button[aria-label="${consumer.label}"]`);

      await clickAndAnnounce(button);

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(button.getAttribute("aria-label")).toBe(consumer.label);
      expect(button.getAttribute("title")).toBe("Couldn't copy");
      expect(
        required<SVGElement>("svg", button).classList.contains("text-text-error-primary"),
      ).toBe(true);
      expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe(
        "Couldn't copy",
      );
    });

    test(`${consumer.name} treats a missing Clipboard API as failure`, async () => {
      setClipboard(undefined);
      mount(consumer.element());
      const button = required<HTMLButtonElement>(`button[aria-label="${consumer.label}"]`);

      await clickAndAnnounce(button);

      expect(button.getAttribute("aria-label")).toBe(consumer.label);
      expect(button.getAttribute("title")).toBe("Couldn't copy");
      expect(
        required<SVGElement>("svg", button).classList.contains("text-text-error-primary"),
      ).toBe(true);
      expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe(
        "Couldn't copy",
      );
    });
  }

  test("message bubble shows and announces a successful copy operation", async () => {
    const onCopy = mock(() => Promise.resolve());
    mount(createElement(MessageBubble, { role: "assistant", onCopy, children: "Answer" }));
    const button = required<HTMLButtonElement>('button[aria-label="Copy"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-label")).toBe("Copy");
    expect(button.getAttribute("title")).toBe("Copied");
    expect(required<SVGElement>("svg.text-lime-600", button)).toBeDefined();
    expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe("Copied");
  });

  test("message bubble reports a rejected copy operation without an unhandled rejection", async () => {
    const onCopy = mock(() => Promise.reject(new Error("denied")));
    mount(createElement(MessageBubble, { role: "assistant", onCopy, children: "Answer" }));
    const button = required<HTMLButtonElement>('button[aria-label="Copy"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-label")).toBe("Copy");
    expect(button.getAttribute("title")).toBe("Couldn't copy");
    expect(required<SVGElement>("svg.text-text-error-primary", button)).toBeDefined();
    expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe(
      "Couldn't copy",
    );
  });

  test("a resolving onCopy override is the only copy operation", async () => {
    const writeText = mock(async (_text: string) => {});
    const onCopy = mock(() => Promise.resolve());
    setClipboard({ writeText });
    mount(consumers[0].element(onCopy));
    const button = required<HTMLButtonElement>('button[aria-label="Copy code"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.getAttribute("title")).toBe("Copied");
    expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe("Copied");
  });

  test("a rejecting onCopy override is the only copy operation", async () => {
    const writeText = mock(async (_text: string) => {});
    const onCopy = mock(() => Promise.reject(new Error("denied")));
    setClipboard({ writeText });
    mount(consumers[1].element(onCopy));
    const button = required<HTMLButtonElement>('button[aria-label="Copy result"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.getAttribute("title")).toBe("Couldn't copy");
    expect(required<HTMLElement>("[data-copy-status]", document.body).textContent).toBe(
      "Couldn't copy",
    );
  });

  test("a synchronous onCopy override is reported without a second copy", async () => {
    const writeText = mock(async (_text: string) => {});
    const onCopy = mock(() => {});
    setClipboard({ writeText });
    mount(consumers[2].element(onCopy));
    const button = required<HTMLButtonElement>('button[aria-label="Copy diff"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.getAttribute("title")).toBe("Copied");
  });

  test("a synchronously throwing onCopy override is reported without a second copy", async () => {
    const writeText = mock(async (_text: string) => {});
    const onCopy = mock(() => {
      throw new Error("denied");
    });
    setClipboard({ writeText });
    mount(consumers[3].element(onCopy));
    const button = required<HTMLButtonElement>('button[aria-label="Copy response"]');

    await clickAndAnnounce(button);

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
    expect(button.getAttribute("title")).toBe("Couldn't copy");
  });
});
