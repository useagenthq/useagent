"use client";

// This hook was written for UseAgent, not copied from T3 Code's
// useCopyToClipboard. It replaces the local copy logic in MessageCopyButton (a
// T3 Code port) and the code block's CopyButton. One body-level live region
// serves the whole page so announcements never sit inside an alert or
// conversation scroller, and long threads mount only one.
import { useCallback, useEffect, useRef, useState } from "react";

export type CopyState = "idle" | "copied" | "failed";

// Give assistive technology time to observe the clear before repeated text returns.
const ANNOUNCE_DELAY_MS = 100;

let copyStatusRegion: HTMLDivElement | null = null;
let mountedCopyControls = 0;
let announcementGeneration = 0;
let announcementTimer: ReturnType<typeof setTimeout> | null = null;
let announcementOwner: object | null = null;
let pendingAnnouncementOwner: object | null = null;

function mountCopyStatusRegion() {
  mountedCopyControls += 1;
  if (copyStatusRegion) return;

  copyStatusRegion = document.createElement("div");
  copyStatusRegion.setAttribute("role", "status");
  copyStatusRegion.setAttribute("aria-live", "polite");
  copyStatusRegion.setAttribute("data-copy-status", "");
  copyStatusRegion.className = "sr-only";
  document.body.appendChild(copyStatusRegion);
}

function clearCopyStatus(owner: object) {
  if (pendingAnnouncementOwner === owner && announcementTimer) {
    clearTimeout(announcementTimer);
    announcementTimer = null;
    pendingAnnouncementOwner = null;
    announcementGeneration += 1;
  }
  if (announcementOwner !== owner || !copyStatusRegion) return;
  copyStatusRegion.textContent = "";
  announcementOwner = null;
}

function unmountCopyStatusRegion(owner: object) {
  clearCopyStatus(owner);
  mountedCopyControls -= 1;
  if (mountedCopyControls > 0) return;

  announcementGeneration += 1;
  if (announcementTimer) clearTimeout(announcementTimer);
  announcementTimer = null;
  pendingAnnouncementOwner = null;
  announcementOwner = null;
  copyStatusRegion?.remove();
  copyStatusRegion = null;
}

function announceCopyStatus(owner: object, message: "Copied" | "Couldn't copy") {
  if (!copyStatusRegion) return;

  const generation = ++announcementGeneration;
  if (announcementTimer) clearTimeout(announcementTimer);
  copyStatusRegion.textContent = "";
  announcementOwner = null;
  pendingAnnouncementOwner = owner;
  announcementTimer = setTimeout(() => {
    announcementTimer = null;
    pendingAnnouncementOwner = null;
    if (!copyStatusRegion || generation !== announcementGeneration) return;
    copyStatusRegion.textContent = message;
    announcementOwner = owner;
  }, ANNOUNCE_DELAY_MS);
}

/** Owns clipboard outcomes and brief visible and announced feedback. */
export function useCopyToClipboard(resetAfterMs: number) {
  const [state, setState] = useState<CopyState>("idle");
  const mounted = useRef(false);
  const attempt = useRef(0);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const owner = useRef({});

  useEffect(() => {
    mounted.current = true;
    mountCopyStatusRegion();
    return () => {
      mounted.current = false;
      attempt.current += 1;
      if (resetTimer.current) clearTimeout(resetTimer.current);
      unmountCopyStatusRegion(owner.current);
    };
  }, []);

  const copy = useCallback(
    async (text: string) => {
      const currentAttempt = ++attempt.current;
      if (resetTimer.current) {
        clearTimeout(resetTimer.current);
        resetTimer.current = null;
      }

      let nextState: CopyState = "failed";
      try {
        if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
        await navigator.clipboard.writeText(text);
        nextState = "copied";
      } catch {
        nextState = "failed";
      }

      if (!mounted.current || currentAttempt !== attempt.current) return;
      setState(nextState);
      announceCopyStatus(owner.current, nextState === "copied" ? "Copied" : "Couldn't copy");
      resetTimer.current = setTimeout(() => {
        if (mounted.current && currentAttempt === attempt.current) {
          setState("idle");
          clearCopyStatus(owner.current);
        }
      }, resetAfterMs);
    },
    [resetAfterMs],
  );

  return { state, copy };
}
