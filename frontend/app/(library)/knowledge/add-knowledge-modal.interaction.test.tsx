// The add-knowledge save failure is asserted in the open modal after the real
// knowledge API sends a request through a stubbed fetch.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import("react");
const { act } = React;
mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect: React.useLayoutEffect }));
const { createRoot } = await import("react-dom/client");
const { AddKnowledgeModal } = await import("./add-knowledge-modal");

const originalFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function dialog(): HTMLElement {
  const match = Array.from(document.body.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
    (element) => element.querySelector("h2")?.textContent === "Add knowledge",
  );
  if (!match) throw new Error("add knowledge dialog did not open");
  return match;
}

function button(label: string, scope: ParentNode = document.body): HTMLButtonElement {
  const match = Array.from(scope.querySelectorAll("button")).find((element) =>
    (element.textContent ?? "").includes(label),
  );
  if (!match) throw new Error(`no button labelled ${label}`);
  return match;
}

async function click(element: HTMLButtonElement) {
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const prototype =
      element instanceof window.HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response("unavailable", { status: 500 })) as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<AddKnowledgeModal folders={["Global"]} onIngested={() => {}} />);
  });
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("AddKnowledgeModal failures", () => {
  test("shows the save failure while keeping the modal open", async () => {
    await click(button("Add knowledge", container ?? document.body));
    const inputs = dialog().querySelectorAll<HTMLInputElement>("input");
    const content = dialog().querySelector<HTMLTextAreaElement>("textarea");
    if (inputs.length < 2 || !content) throw new Error("knowledge fields did not open");
    await type(inputs[0], "Review convention");
    await type(inputs[1], "When reviewing changes");
    await type(content, "Check the member-facing result.");
    await click(button("Save", dialog()));

    expect(dialog().textContent).toContain(
      "Couldn’t save this knowledge. Check your connection and try again.",
    );
  });
});
