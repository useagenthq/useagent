// The interaction half of the rail tests: register happy-dom's globals BEFORE
// react-dom/client loads, mount the real MessageScrollerRail beside a
// conversation of 1000 turns, activate a tick and read the live focus and
// scroll. Enter or Space on a button fire a click with detail 0.
import { expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  } as unknown as typeof IntersectionObserver;
}

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MessageScrollerRail } = await import("./message-scroller-rail");
import type { RefObject } from "react";

const TURNS = 1000;

async function mountRail() {
  const scroller = document.createElement("div");
  scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });
  const turns = Array.from({ length: TURNS }, (_, index) => {
    const turn = document.createElement("div");
    turn.dataset.runId = `run-${index}`;
    turn.getBoundingClientRect = () => ({ top: index * 500 - scroller.scrollTop }) as DOMRect;
    scroller.appendChild(turn);
    return { run: { id: `run-${index}`, prompt: `message ${index + 1}` } };
  });
  document.body.appendChild(scroller);
  const scrollRef: RefObject<HTMLElement | null> = { current: scroller };

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageScrollerRail turns={turns} scrollRef={scrollRef} />);
  });
  const ticks = [...host.querySelectorAll<HTMLButtonElement>("button")];
  const cleanup = () => {
    root.unmount();
    host.remove();
    scroller.remove();
  };
  return { scroller, ticks, cleanup };
}

test("every turn of a 1000 turn thread has a tick, the first and newest included", async () => {
  const { ticks, cleanup } = await mountRail();
  expect(ticks.length).toBe(TURNS);
  expect(ticks[0]?.getAttribute("aria-label")).toBe("Jump to message 1: message 1");
  expect(ticks[TURNS - 1]?.getAttribute("aria-label")).toBe(`Jump to message ${TURNS}: message ${TURNS}`);
  cleanup();
});

test("Enter on the newest tick jumps to that message and moves focus into it", async () => {
  const { scroller, ticks, cleanup } = await mountRail();
  const last = ticks[TURNS - 1] as HTMLButtonElement;
  last.focus();
  await act(async () => {
    last.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
  });
  const turn = scroller.querySelector<HTMLElement>(`[data-run-id="run-${TURNS - 1}"]`);
  expect(scroller.scrollTop).toBe((TURNS - 1) * 500 - 8);
  expect(document.activeElement).toBe(turn);
  expect(turn?.tabIndex).toBe(-1);
  cleanup();
});

test("a jump to the first tick lands focus on the first message", async () => {
  const { scroller, ticks, cleanup } = await mountRail();
  scroller.scrollTop = 40_000;
  await act(async () => {
    ticks[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
  });
  expect(scroller.scrollTop).toBe(-8);
  expect(document.activeElement).toBe(scroller.querySelector('[data-run-id="run-0"]'));
  cleanup();
});
