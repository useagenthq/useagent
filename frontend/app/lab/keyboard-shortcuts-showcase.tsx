"use client";

import { useState } from "react";
import { Button } from "@/components/base/buttons/button";
import { KeyboardShortcutsDialog } from "@/components/shell/keyboard-shortcuts-sheet";

export function KeyboardShortcutsShowcase() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" size="xs" onClick={() => setOpen(true)}>
        Open keyboard shortcuts
      </Button>
      <KeyboardShortcutsDialog open={open} onOpenChange={setOpen} platform="mac" />
    </>
  );
}
