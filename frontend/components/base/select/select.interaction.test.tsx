import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Select, SelectItem } = await import("./select");

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

const ACTIVE_CLASS = "bg-dropdown-item-hover-background";

function option(name: string) {
  const match = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
    (candidate) => candidate.textContent === name,
  );
  if (!match) throw new Error(`Missing ${name} option`);
  return match;
}

async function openSelect() {
  const trigger = container?.querySelector("button");
  if (!(trigger instanceof HTMLButtonElement)) throw new Error("Missing Select trigger");
  await act(async () => trigger.click());
  return trigger;
}

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <Select aria-label="Greek letter" defaultSelectedKey="beta">
        <SelectItem id="alpha">Alpha</SelectItem>
        <SelectItem id="beta">Beta</SelectItem>
        <SelectItem id="gamma">Gamma</SelectItem>
      </Select>,
    );
  });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  document.documentElement.className = "";
});

describe("SelectItem interaction", () => {
  test("focus moves the active surface independently from selection", async () => {
    const trigger = await openSelect();
    const selectedOption = option("Beta");
    await act(async () => {
      selectedOption.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });

    const alpha = option("Alpha");
    const beta = option("Beta");
    const gamma = option("Gamma");

    expect(gamma.hasAttribute("data-focused")).toBe(true);
    expect(gamma.classList.contains(ACTIVE_CLASS)).toBe(true);
    expect(beta.hasAttribute("data-focused")).toBe(false);
    expect(beta.classList.contains(ACTIVE_CLASS)).toBe(false);
    expect(beta.getAttribute("aria-selected")).toBe("true");

    expect(beta.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(1);
    expect(alpha.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(0);
    expect(gamma.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(0);
    expect(beta.textContent).toBe("Beta");

    await act(async () => {
      alpha.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      alpha.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    expect(alpha.hasAttribute("data-hovered")).toBe(true);
    expect(alpha.hasAttribute("data-focused")).toBe(true);
    expect(alpha.classList.contains(ACTIVE_CLASS)).toBe(true);
    expect(gamma.classList.contains(ACTIVE_CLASS)).toBe(false);
    expect(
      Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).filter((item) =>
        item.classList.contains(ACTIVE_CLASS),
      ),
    ).toHaveLength(1);

    await act(async () => alpha.click());
    expect(trigger.textContent).toContain("Alpha");
    expect(trigger.querySelectorAll("svg")).toHaveLength(1);
    expect(trigger.querySelector("svg.ml-auto")).toBeNull();
  });
});
