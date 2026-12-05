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
//   shared local clipboard state with the same 1s reset and polite success or
//   failure announcement (no toast system here).
// - Their shadcn Button + base-ui Tooltip -> a plain tokened button + the
//   BoardUI tooltip (react-aria; the plain button is wrapped in Focusable so
//   TooltipTrigger can attach hover/focus behavior). The size/variant props
//   are dropped - one fixed size serves this surface.
// - Upstream's aria-label "Copy link" is a misnomer; ours says "Copy message".
// - The outline border is dropped: a bare icon with a neutral hover, the way
//   their current message footer draws it beside the timestamp.

import { RiCheckLine, RiErrorWarningLine, RiFileCopyLine } from "@remixicon/react";
import { memo } from "react";
import { Focusable } from "react-aria-components";
import { Tooltip, TooltipTrigger } from "@/components/base/tooltip/tooltip";
import { useCopyToClipboard } from "./use-copy-to-clipboard";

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
  const { state, copy } = useCopyToClipboard(COPIED_RESET_MS);
  const tooltipText = state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy to clipboard";

  return (
    <TooltipTrigger delay={200}>
      <Focusable>
        <button
          type="button"
          data-session-ui="message-copy-button"
          aria-label={label}
          onClick={() => void copy(text)}
          className="tap-area flex size-6 items-center justify-center rounded-md text-text-tertiary outline-none transition-colors hover:bg-background-secondary-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus-ring"
        >
          {state === "copied" ? (
            <RiCheckLine className="size-3.5 text-lime-600" />
          ) : state === "failed" ? (
            <RiErrorWarningLine className="size-3.5 text-text-error-primary" />
          ) : (
            <RiFileCopyLine className="size-3.5" />
          )}
        </button>
      </Focusable>
      <Tooltip size="sm">{tooltipText}</Tooltip>
    </TooltipTrigger>
  );
});
