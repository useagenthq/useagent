import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { useState } from "react";
import type { ComposerSubmit } from "./composer";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

mock.module("@/hooks/use-capability-catalog", () => ({
  invalidateCapabilityCatalog: () => {},
  useCapabilityCatalog: () => ({ catalog: null }),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("./composer");

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

function Harness({ onSubmit }: { onSubmit: ComposerSubmit }) {
  const [engine, setEngine] = useState<"opencode" | "claude">("opencode");

  return (
    <>
      <button type="button" onClick={() => setEngine("claude")}>
        Continue on another engine
      </button>
      <Composer
        variant="compact"
        engine={engine}
        defaultEngine={engine}
        defaultModel="claude-sonnet-4-5"
        defaultMemoryScope="org"
        onSubmit={onSubmit}
      />
    </>
  );
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

test("a normal reply uses the engine selected by an accepted fallback", async () => {
  let submittedEngine: unknown;
  const onSubmit: ComposerSubmit = async (_text, engine) => {
    submittedEngine = engine;
  };

  await act(async () => root?.render(<Harness onSubmit={onSubmit} />));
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
