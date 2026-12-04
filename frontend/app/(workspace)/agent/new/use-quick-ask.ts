import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { UseAgentDesktopBridge } from "@/components/runners/desktop-bridge";
import { takeQuickAskText } from "./quick-ask-readiness";

export function useQuickAskPrompt(
  bridge: UseAgentDesktopBridge | null,
  bridgeStateSet: boolean,
  prompt: string,
  setPrompt: Dispatch<SetStateAction<string>>,
): string | null {
  const takeStarted = useRef(false);
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const [pending, setPending] = useState<string | null>(null);
  useEffect(() => {
    if (!bridgeStateSet || takeStarted.current) return;
    takeStarted.current = true;
    const before = promptRef.current;
    const take = bridge?.takeQuickAsk;
    const fill = async () => {
      const text = await takeQuickAskText(typeof take === "function" ? take.bind(bridge) : undefined);
      if (!text) return;
      // Typed while the text was on its way: keep the person's words, add the quick ask, send nothing.
      if (promptRef.current !== before) {
        setPrompt((current) => (current.trim() ? `${current}\n\n${text}` : text));
        return;
      }
      setPrompt(text);
      setPending(text);
    };
    void fill();
  }, [bridge, bridgeStateSet, setPrompt]);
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
