import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { readFileSync } from "node:fs";
import { useMemo, useRef, useState } from "react";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { GithubConnectedRow, useAddMenuDismiss } = await import("./composer-add-menu");
const { ComposerAddButton } = await import("../pro/composer-panel/composer-panel");
const { useDismissOnOutsidePress } = await import("../../utils/use-dismiss-on-outside-press");

function AddMenuHarness() {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsidePressRefs = useMemo(() => [containerRef], []);
  useAddMenuDismiss({
    open,
    onClose: () => setOpen(false),
    containerRef,
    triggerRef,
  });
  useDismissOnOutsidePress(open, () => setOpen(false), outsidePressRefs);

  return (
    <>
      <div ref={containerRef}>
        <ComposerAddButton
          ref={triggerRef}
          aria-label="Add context"
          open={open}
          controls="test-add-context-popover"
          onToggle={() => setOpen((current) => !current)}
        />
        {open ? (
          <div id="test-add-context-popover" role="group" aria-label="Add context">
            <button type="button">Inside</button>
          </div>
        ) : null}
      </div>
      <button type="button" onPointerDown={(event) => event.stopPropagation()}>
        Outside
      </button>
      <input aria-label="Outside input" />
    </>
  );
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(<AddMenuHarness />));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

function button(label: string) {
  const match = Array.from(document.querySelectorAll("button")).find(
    (candidate) =>
      candidate.textContent === label || candidate.getAttribute("aria-label") === label,
  );
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing ${label} button`);
  return match;
}

async function openMenu() {
  await act(async () => button("Add context").click());
  const popover = document.querySelector('[aria-label="Add context"][role="group"]');
  expect(popover instanceof HTMLElement).toBe(true);
  return popover as HTMLElement;
}

function popoverIsOpen() {
  return document.querySelector('[aria-label="Add context"][role="group"]') !== null;
}

describe("add-context popover dismissal", () => {
  test("a non-Escape key on document leaves the popover open when the add button has focus", async () => {
    await openMenu();
    const trigger = button("Add context");
    expect(trigger instanceof HTMLButtonElement).toBe(true);
    trigger.focus();

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(true);
    expect(document.activeElement === trigger).toBe(true);
  });

  test("Escape closes and returns focus to the add button", async () => {
    const popover = await openMenu();
    const inside = button("Inside");
    expect(popover.contains(inside)).toBe(true);
    inside.focus();

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === button("Add context")).toBe(true);
  });

  test("Escape with body focus closes and returns focus to the add button", async () => {
    await openMenu();
    const inside = button("Inside");
    expect(inside instanceof HTMLButtonElement).toBe(true);
    inside.focus();
    const activeElement = document.activeElement;
    expect(activeElement instanceof HTMLElement).toBe(true);
    (activeElement as HTMLElement).blur();
    expect(document.activeElement === document.body).toBe(true);
    const trigger = button("Add context");
    expect(trigger instanceof HTMLButtonElement).toBe(true);

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === trigger).toBe(true);
  });

  test("a propagation-stopped outside pointerdown closes without stealing focus", async () => {
    await openMenu();
    const outside = button("Outside");
    expect(outside instanceof HTMLButtonElement).toBe(true);
    outside.focus();

    await act(async () =>
      outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === outside).toBe(true);
  });

  test("a pointerdown inside the popover leaves it open", async () => {
    const popover = await openMenu();
    const inside = button("Inside");
    expect(popover.contains(inside)).toBe(true);

    await act(async () => inside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));

    expect(popoverIsOpen()).toBe(true);
  });

  test("Escape in an outside text input closes the popover and leaves focus in the input", async () => {
    await openMenu();
    const outsideInput = document.querySelector('[aria-label="Outside input"]');
    expect(outsideInput instanceof HTMLInputElement).toBe(true);
    (outsideInput as HTMLInputElement).focus();

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === outsideInput).toBe(true);
  });

  test("a default-prevented Escape leaves the popover open", async () => {
    await openMenu();
    const inside = button("Inside");
    expect(inside instanceof HTMLButtonElement).toBe(true);
    inside.focus();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    event.preventDefault();
    expect(event.defaultPrevented).toBe(true);

    await act(async () => document.dispatchEvent(event));

    expect(popoverIsOpen()).toBe(true);
    expect(document.activeElement === inside).toBe(true);
  });

  test("an Escape during IME composition leaves the popover open", async () => {
    await openMenu();
    const inside = button("Inside");
    expect(inside instanceof HTMLButtonElement).toBe(true);
    inside.focus();

    await act(async () =>
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }),
      ),
    );

    expect(popoverIsOpen()).toBe(true);
    expect(document.activeElement === inside).toBe(true);
  });

  test("Escape while closed does nothing", async () => {
    const outside = button("Outside");
    outside.focus();

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === outside).toBe(true);
  });

  test("Escape while closed with focus on the page body leaves focus there", async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement === document.body).toBe(true);

    await act(async () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
    );

    expect(popoverIsOpen()).toBe(false);
    expect(document.activeElement === document.body).toBe(true);
  });

  test("uses plain popover semantics in the harness and new-thread composer", async () => {
    const popover = await openMenu();
    expect(popover instanceof HTMLElement).toBe(true);
    const trigger = button("Add context");
    expect(trigger instanceof HTMLButtonElement).toBe(true);
    const newTaskSource = readFileSync(
      new URL("../../app/(workspace)/agent/new/new-task-composer.tsx", import.meta.url),
      "utf8",
    );
    const replyComposerSource = readFileSync(new URL("./composer.tsx", import.meta.url), "utf8");
    const addMenuSource = readFileSync(new URL("./composer-add-menu.tsx", import.meta.url), "utf8");

    expect(document.querySelector('[role="menu"]') === null).toBe(true);
    expect(trigger.hasAttribute("aria-haspopup")).toBe(false);
    expect(trigger.getAttribute("aria-controls")).toBe("test-add-context-popover");
    expect(newTaskSource.includes("useAddMenuDismiss({")).toBe(true);
    expect(newTaskSource.includes("useDismissOnOutsidePress(")).toBe(true);
    expect(newTaskSource.includes('role="group"')).toBe(true);
    expect(newTaskSource.includes('role="menu"')).toBe(false);
    // The reply composer keeps its own wiring (composer.tsx is at its line cap); its
    // shared popover only drops the menu role.
    expect(replyComposerSource.includes("<AddContextMenu")).toBe(true);
    expect(addMenuSource.includes('className="absolute bottom-full left-0 z-30 mb-2 w-full"')).toBe(
      true,
    );
    expect(addMenuSource.includes('className="w-[340px] max-w-full origin-bottom-left')).toBe(true);
    expect(addMenuSource.includes('role="menu"')).toBe(false);
  });
});

describe("GitHub status row", () => {
  test("shows the existing Connected status without a link when GitHub is configured", async () => {
    await act(async () => root?.render(<GithubConnectedRow configured />));

    expect(container?.textContent).toBe("GitHubRead pull requests & issuesConnected");
    expect(container?.querySelector("a")).toBeNull();
  });

  test("links the Not connected status to Settings integrations when GitHub is not configured", async () => {
    await act(async () => root?.render(<GithubConnectedRow configured={false} />));

    const link = container?.querySelector("a");
    expect(container?.textContent).not.toContain("Connected");
    expect(link?.textContent).toBe("Not connected");
    expect(link?.getAttribute("href")).toBe("/settings#integrations");
    expect(link?.getAttribute("aria-label")).toBe("Not connected. Set up GitHub in Settings");
  });

  test("shows no status while the setup is unknown", async () => {
    await act(async () => root?.render(<GithubConnectedRow configured={null} />));

    expect(container?.textContent).toBe("GitHubRead pull requests & issues");
    expect(container?.querySelector("a")).toBeNull();
  });
});
