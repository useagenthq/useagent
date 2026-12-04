"use client";

// useAgent component. Original work inspired by the beui.dev "Message Scroller"
// pattern: a slim vertical tick rail hugging the conversation's right edge, one
// tick per turn, the in-view turn highlighted, clicking a tick jumps to that turn.
// Rebuilt on OUR turn model + semantic tokens (not vendored code).
//
// No new state model: the ticks derive from the turns array, the in-view turn is
// tracked by ONE IntersectionObserver rooted on the existing scroll container, and
// jumping reuses that container's scroll (so the reader-aware stick-to-bottom logic
// in Conversation is never duplicated or fought).

import { type RefObject, useEffect, useRef, useState } from "react";
import { cleanPrompt } from "@/components/chat/types";
import { cx as cn } from "@/utils/cx";

/** Below this many turns the rail adds no navigational value, so it is hidden. */
export const MIN_TURNS_FOR_SCROLLER = 4;

export function shouldShowScrollerRail(turnCount: number): boolean {
  return turnCount >= MIN_TURNS_FOR_SCROLLER;
}

export type ScrollerTick = { id: string; snippet: string };

const SNIPPET_MAX = 40;

/** The first ~40 chars of a turn's cleaned prompt, for the tick's hover title. */
export function scrollerTickSnippet(prompt: string): string {
  const clean = cleanPrompt(prompt).replace(/\s+/g, " ").trim();
  if (clean.length <= SNIPPET_MAX) return clean;
  return `${clean.slice(0, SNIPPET_MAX).trimEnd()}…`;
}

export function deriveScrollerTicks(
  turns: readonly { run: { id: string; prompt: string } }[],
): ScrollerTick[] {
  return turns.map((t) => ({ id: t.run.id, snippet: scrollerTickSnippet(t.run.prompt) }));
}

/** The topmost turn currently intersecting the viewport is the one "in view";
 *  fall back to the last-known active index when nothing intersects (mid-fling). */
export function pickActiveTurnIndex(visible: ReadonlySet<number>, fallback: number): number {
  let min = -1;
  for (const index of visible) if (min === -1 || index < min) min = index;
  return min === -1 ? fallback : min;
}

export function jumpToTurn(
  container: Pick<HTMLElement, "scrollTop" | "getBoundingClientRect">,
  turn: Pick<HTMLElement, "getBoundingClientRect">,
): void {
  container.scrollTop += turn.getBoundingClientRect().top - container.getBoundingClientRect().top - 8;
}

function findRunTurn(container: HTMLElement, runId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-run-id="${CSS.escape(runId)}"]`);
}

/** Jump to the turn of run `runId` inside the conversation's scroll container.
 *  False when no turn of that run is rendered there. */
export function jumpToRunTurn(container: HTMLElement, runId: string): boolean {
  const turn = findRunTurn(container, runId);
  if (!turn) return false;
  jumpToTurn(container, turn);
  return true;
}

/** Jump to the turn of run `runId` and move focus onto it, so keyboard and
 *  screen reader users land on the message the rail took them to. The turn
 *  becomes programmatically focusable (tabIndex -1) without joining the tab
 *  order; the scroll stays where the jump put it. */
export function jumpToRunTurnAndFocus(container: HTMLElement, runId: string): boolean {
  const turn = findRunTurn(container, runId);
  if (!turn) return false;
  jumpToTurn(container, turn);
  if (!turn.hasAttribute("tabindex")) turn.tabIndex = -1;
  turn.focus({ preventScroll: true });
  return true;
}

/** Scroll the rail itself (never its ancestors) just enough to show `tick`,
 *  so the in-view turn's tick stays visible on a rail longer than its height. */
export function revealTick(
  rail: Pick<HTMLElement, "scrollTop" | "clientHeight">,
  tick: Pick<HTMLElement, "offsetTop" | "offsetHeight">,
): void {
  const top = tick.offsetTop;
  const bottom = top + tick.offsetHeight;
  if (top < rail.scrollTop) rail.scrollTop = top;
  else if (bottom > rail.scrollTop + rail.clientHeight) rail.scrollTop = bottom - rail.clientHeight;
}

/** Reader input anywhere on the page (the rail and the scroll-to-end pill
 *  included) takes the scroll back from a held turn. */
const READER_INPUT_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Keep the turn of run `runId` where `jumpToRunTurn` put it while the thread
 * settles around it: a long thread's window fills turns in from sized
 * placeholders and can drop the turn back to one, and rendered content (code,
 * images) changes height after the first paint. Whenever a turn in the
 * container resizes, the turn is jumped to again, until the reader scrolls,
 * clicks or types. Returns the release, for effect cleanup.
 */
export function holdRunTurn(container: HTMLElement, runId: string): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(() => {
    jumpToRunTurn(container, runId);
  });
  function release() {
    observer.disconnect();
    for (const type of READER_INPUT_EVENTS) window.removeEventListener(type, release, true);
  }
  for (const turn of container.querySelectorAll<HTMLElement>("[data-run-id]")) observer.observe(turn);
  for (const type of READER_INPUT_EVENTS) {
    window.addEventListener(type, release, { capture: true, passive: true });
  }
  return release;
}

/**
 * The turn-jump rail. Renders nothing under MIN_TURNS_FOR_SCROLLER turns, and is
 * hidden on narrow viewports via a responsive class (no value on small screens).
 * The container is pointer-events-none so it never intercepts text selection; only
 * the tick buttons opt back in.
 */
export function MessageScrollerRail({
  turns,
  scrollRef,
}: {
  turns: readonly { run: { id: string; prompt: string } }[];
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const ticks = deriveScrollerTicks(turns);
  const idsRef = useRef<string[]>([]);
  idsRef.current = ticks.map((t) => t.id);
  const idsKey = idsRef.current.join("|");

  const [activeIndex, setActiveIndex] = useState(0);
  const visibleRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const container = scrollRef.current;
    const ids = idsRef.current;
    if (!container || ids.length < MIN_TURNS_FOR_SCROLLER) return;

    const idToIndex = new Map(ids.map((id, index) => [id, index] as const));
    visibleRef.current = new Set();

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.runId;
          const index = id !== undefined ? idToIndex.get(id) : undefined;
          if (index === undefined) continue;
          if (entry.isIntersecting) visibleRef.current.add(index);
          else visibleRef.current.delete(index);
        }
        setActiveIndex((prev) => pickActiveTurnIndex(visibleRef.current, prev));
      },
      { root: container, threshold: 0 },
    );

    for (const el of container.querySelectorAll<HTMLElement>("[data-run-id]")) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [scrollRef, idsKey]);

  // A rail with more ticks than fit scrolls; keep the in-view turn's tick on it.
  const railRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const rail = railRef.current;
    const tick = rail?.children[activeIndex];
    if (rail && tick instanceof HTMLElement) revealTick(rail, tick);
  }, [activeIndex, idsKey]);

  if (ticks.length < MIN_TURNS_FOR_SCROLLER) return null;

  const jumpTo = (index: number) => {
    const container = scrollRef.current;
    const id = idsRef.current[index];
    if (!container || id === undefined) return;
    jumpToRunTurnAndFocus(container, id);
  };

  // The ticks never shrink and the rail scrolls once they outgrow it, so the
  // first and newest turns stay reachable on a long thread. Auto margins on the
  // first and last tick center a short rail without the overflow clipping the
  // top that justify-center causes on a long one. Each tick's 18px hit area is
  // the old 14px button plus its 4px gap, so the spacing is unchanged.
  return (
    <nav
      ref={railRef}
      data-session-ui="message-scroller-rail"
      aria-label="Jump to a message"
      className="pointer-events-none absolute inset-y-4 right-2 z-20 hidden flex-col items-end overflow-y-auto [scrollbar-width:none] lg:flex [&::-webkit-scrollbar]:hidden"
    >
      {ticks.map((tick, index) => {
        const active = index === activeIndex;
        return (
          <button
            key={tick.id}
            type="button"
            title={tick.snippet}
            aria-label={`Jump to message ${index + 1}: ${tick.snippet}`}
            aria-current={active ? "true" : undefined}
            onClick={() => jumpTo(index)}
            className="group pointer-events-auto flex h-4.5 w-3 shrink-0 items-center justify-end rounded-sm outline-none first:mt-auto last:mb-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-focus-ring"
          >
            <span
              className={cn(
                "h-0.5 rounded-full transition-all duration-200",
                active
                  ? "w-2.5 bg-foreground-icon-secondary"
                  : "w-1.5 bg-border-button-hover group-hover:w-2.5 group-hover:bg-foreground-icon-tertiary",
              )}
            />
          </button>
        );
      })}
    </nav>
  );
}
