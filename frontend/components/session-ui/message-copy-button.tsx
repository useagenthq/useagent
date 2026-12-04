"use client";

// Vendored from T3 Code (https://t3.chat - T3 Tools Inc), MIT License.
// Copyright (c) 2026 T3 Tools Inc. Upstream commit 7c1bdd6e1.
//
// Source: apps/web/src/components/chat/MessageCopyButton.tsx (the copy
// affordance on a settled assistant message: small outline icon button,
// copy -> brief check state, "Copy to clipboard" tooltip).
//
// Port notes:
// - lucide CopyIcon/CheckIcon -> @remixicon/react RiFileCopyLine/RiCheckLine.
// - Their useCopyToClipboard hook + anchoredToastManager "Copied!" toast -> a
//   local copied flag on navigator.clipboard.writeText with the same 1s reset;
//   a copy failure simply leaves the idle icon (no toast system here).
// - Their shadcn Button + base-ui Tooltip -> a plain tokened button + the
//   BoardUI tooltip (react-aria; the plain button is wrapped in Focusable so
//   TooltipTrigger can attach hover/focus behavior). The size/variant props
//   are dropped - one fixed size serves this surface.
// - Upstream's aria-label "Copy link" is a misnomer; ours says "Copy message".
// - The outline border is dropped: a bare icon with a neutral hover, the way
//   their current message footer draws it beside the timestamp.

import { RiCheckLine, RiFileCopyLine } from "@remixicon/react";
import { memo, useEffect, useRef, useState } from "react";
import { Focusable } from "react-aria-components";
import { Tooltip, TooltipTrigger } from "@/components/base/tooltip/tooltip";

const COPIED_RESET_MS = 1000;

/** Copies the settled answer markdown (or any text handed to it, such as a
 *  failed run's reason) to the clipboard with a brief check state. */
export const MessageCopyButton = memo(function MessageCopyButton({
  text,
  label = "Copy message",
}: {
  /** The text, copied verbatim. */
  text: string;
  /** The accessible name; "Copy message" for the settled answer. */
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return; // nothing was copied - keep the idle icon
    }
    setCopied(true);
    if (resetTimer.current) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
  };

  return (
    <TooltipTrigger delay={200}>
      <Focusable>
        <button
          type="button"
          data-session-ui="message-copy-button"
          aria-label={label}
          disabled={copied}
          onClick={() => void copy()}
          className="tap-area flex size-6 items-center justify-center rounded-md text-text-tertiary outline-none transition-colors hover:bg-background-secondary-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          {copied ? (
            <RiCheckLine className="size-3.5 text-lime-600" />
          ) : (
            <RiFileCopyLine className="size-3.5" />
          )}
        </button>
      </Focusable>
      <Tooltip size="sm">Copy to clipboard</Tooltip>
    </TooltipTrigger>
  );
});
