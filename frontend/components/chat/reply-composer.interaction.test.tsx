import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useState } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ReplyComposer } = await import("./reply-composer");

const originalFetch = globalThis.fetch;
const eventSourceDescriptor = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

function Harness({ onReply }: { onReply: (...args: unknown[]) => Promise<void> }) {
  const [engine, setEngine] = useState<"opencode" | "claude">("opencode");

  return (
    <>
      <button type="button" onClick={() => setEngine("claude")}>
        Continue on another engine
      </button>
      <ReplyComposer
        engine={engine}
        model="claude-sonnet-4-5"
        memoryScope="org"
        pending={false}
        onReply={onReply}
      />
    </>
  );
}

beforeEach(async () => {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({}),
  });
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    value: class extends EventTarget {
      constructor(_url: string | URL) {
        super();
      }

      close() {}
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
  if (eventSourceDescriptor) Object.defineProperty(globalThis, "EventSource", eventSourceDescriptor);
  else Reflect.deleteProperty(globalThis, "EventSource");
});

test("a normal reply uses the engine selected by an accepted fallback", async () => {
  let submittedEngine: unknown;
  const onReply = async (...args: unknown[]) => {
    submittedEngine = args[1];
  };

  await act(async () => root?.render(<Harness onReply={onReply} />));
  const fallbackButton = [...document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Continue on another engine"),
  );
  expect(fallbackButton).toBeInstanceOf(HTMLButtonElement);
  await act(async () => fallbackButton?.click());

  const textarea = container?.querySelector("textarea");
  expect(textarea).toBeInstanceOf(HTMLTextAreaElement);
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    valueSetter?.call(textarea, "Continue with the selected engine");
    textarea?.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const sendButton = [...(container?.querySelectorAll("button") ?? [])].find(
    (button) => button.getAttribute("aria-label") === "Send",
  );
  expect(sendButton).toBeInstanceOf(HTMLButtonElement);
  await act(async () => sendButton?.click());

  expect(submittedEngine).toBe("claude");
});
