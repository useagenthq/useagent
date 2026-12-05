import { useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import type { UseAgentDesktopBridge } from "@/components/runners/desktop-bridge";
import { takeQuickAskText } from "./quick-ask-readiness";

/**
 * Any of these since the page loaded means the member is using New thread; beforeunload means it is
 * leaving (a reload, say), so a read still on its way is not taken. It only listens and never asks to stay.
 */
const TOUCHES = ["keydown", "pointerdown", "paste", "drop", "input", "beforeunload"] as const;
const subscribeToNothing = () => () => {};

/**
 * A quick ask goes only into an untouched New thread: opened without a query string, no text, and no key,
 * pointer, paste, drop or input since it loaded. Any other New thread takes nothing; the quick ask stays
 * with the app, and in its window, until a fresh New thread takes it and confirms.
 */
export function useQuickAskPrompt(
  bridge: UseAgentDesktopBridge | null,
  bridgeStateSet: boolean,
  prompt: string,
  setPrompt: Dispatch<SetStateAction<string>>,
): string | null {
  const takeStarted = useRef(false);
  const alive = useRef(false);
  const touched = useRef(false);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  // True when this page was hydrated from server HTML: the member could act before the listeners below.
  const hydrated = useRef(useSyncExternalStore(subscribeToNothing, () => false, () => true));
  const [pending, setPending] = useState<string | null>(null);
  const untouched = () => !touched.current && !promptRef.current.trim();
  useEffect(() => {
    alive.current = true;
    touched.current ||= window.location.search !== ""
      || (hydrated.current && navigator.userActivation?.hasBeenActive === true);
    // Touching the page also stops an automatic send still waiting for the composer to be ready.
    const touch = () => {
      touched.current = true;
      setPending(null);
    };
    for (const type of TOUCHES) window.addEventListener(type, touch, true);
    return () => {
      alive.current = false;
      for (const type of TOUCHES) window.removeEventListener(type, touch, true);
    };
  }, []);
  useEffect(() => {
    if (!bridgeStateSet || takeStarted.current) return;
    takeStarted.current = true;
    if (!untouched()) return;
    const take = bridge?.takeQuickAsk;
    void (async () => {
      const text = await takeQuickAskText(typeof take === "function" ? take.bind(bridge) : undefined);
      // Touched or closed while the text was on its way: it stays with the app, unconfirmed.
      if (!text || !alive.current || !untouched()) return;
      setPrompt(text);
      setPending(text);
      bridge?.confirmQuickAsk?.(text);
    })();
  }, [bridge, bridgeStateSet, setPrompt]);
  // A quick ask sent while this page is open: an untouched New thread loads fresh, and that page takes it.
  useEffect(() => bridge?.onQuickAsk?.(() => {
    if (!untouched()) return;
    // Leaving: a read still on its way must not take the quick ask into this page.
    touched.current = true;
    window.location.assign("/agent/new");
  }), [bridge]);
  return pending;
}

export function useSubmitQuickAsk(
  pending: string | null,
  ready: boolean,
  prompt: string,
  submitting: boolean,
  submit: () => Promise<void>,
): void {
  const finished = useRef(false);
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    if (!pending || finished.current) return;
    if (prompt !== pending || submitting) {
      finished.current = true;
      return;
    }
    if (!ready) return;
    finished.current = true;
    void submitRef.current();
  }, [pending, prompt, ready, submitting]);
}
