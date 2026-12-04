"use client";

import * as React from "react";
import { Kbd } from "@/components/base/kbd/kbd";
import * as Modal from "@/components/base/modal/modal";
import {
  isTypingTarget,
  KEYBOARD_SHORTCUTS,
  matchesShortcut,
  type ShortcutPlatform,
  shortcutKeys,
  shortcutPlatform,
} from "./keyboard-shortcuts";

const GROUPS = [...new Set(KEYBOARD_SHORTCUTS.map((shortcut) => shortcut.group))];

function accessibleKeyName(key: string): string {
  if (key === "⌘") return "Command";
  if (key === "Ctrl") return "Control";
  if (key === "?") return "Question mark";
  if (key === "'") return "Apostrophe";
  return key;
}

function ShortcutCaps({ keys }: { keys: readonly string[] }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span className="sr-only">{keys.map(accessibleKeyName).join(" ")}</span>
      <span className="contents" aria-hidden="true">
        {keys.map((key) => (
          <Kbd key={key}>{key}</Kbd>
        ))}
      </span>
    </span>
  );
}

export function KeyboardShortcutsDialog({
  open,
  onOpenChange,
  platform,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platform: ShortcutPlatform;
}) {
  return (
    <Modal.Root open={open} onOpenChange={onOpenChange}>
      <Modal.Content instant className="max-w-[32rem] border border-border-button-default">
        <Modal.Header className="py-3.5">
          <Modal.Title className="text-body-2-medium">Keyboard shortcuts</Modal.Title>
          <Modal.Description className="sr-only">
            Keys you can press anywhere in UseAgent, grouped by area.
          </Modal.Description>
        </Modal.Header>
        <Modal.Body className="space-y-4 py-4">
          {GROUPS.map((group) => (
            <section key={group} aria-labelledby={`shortcut-group-${group.toLowerCase()}`}>
              <h3
                id={`shortcut-group-${group.toLowerCase()}`}
                className="mb-1 text-caption-1-medium text-text-tertiary"
              >
                {group}
              </h3>
              <div className="divide-y divide-border-button-default">
                {KEYBOARD_SHORTCUTS.filter((shortcut) => shortcut.group === group).map(
                  (shortcut) => (
                    <div
                      key={shortcut.id}
                      data-shortcut-id={shortcut.id}
                      className="flex min-h-9 items-center justify-between gap-4 py-1.5"
                    >
                      <span className="text-body-2-regular text-text-primary">
                        {shortcut.description}
                      </span>
                      <ShortcutCaps keys={shortcutKeys(shortcut, platform)} />
                    </div>
                  ),
                )}
              </div>
            </section>
          ))}
        </Modal.Body>
      </Modal.Content>
    </Modal.Root>
  );
}

export function KeyboardShortcutsSheet() {
  const [open, setOpen] = React.useState(false);
  const [platform, setPlatform] = React.useState<ShortcutPlatform>("mac");

  React.useEffect(() => {
    setPlatform(shortcutPlatform(navigator.platform));
  }, []);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isTypingTarget(event.target)) return;
      if (!matchesShortcut("show-keyboard-shortcuts", event)) return;
      if (
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
      )
        return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return <KeyboardShortcutsDialog open={open} onOpenChange={setOpen} platform={platform} />;
}
