// A reply's image from another host waits for the reader: mounted under
// happy-dom, the image is a button until clicked, then loads without a
// referrer; an image this app serves loads at once.
import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Markdown } = await import("./markdown");

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
});

function mount(markdown: string): HTMLDivElement {
  const view = document.createElement("div");
  document.body.append(view);
  const created = createRoot(view);
  host = view;
  root = created;
  act(() => created.render(<Markdown>{markdown}</Markdown>));
  return view;
}

describe("Markdown images", () => {
  test("an image from another host loads only after the reader asks", () => {
    const view = mount("![Chart](https://cdn.example.com/chart.png?q=1)");
    expect(view.querySelector("img")).toBeNull();
    const button = view.querySelector("button");
    expect(button?.textContent).toBe("Show image from cdn.example.com");
    act(() => button?.click());
    const image = view.querySelector("img");
    expect(image?.getAttribute("src")).toBe("https://cdn.example.com/chart.png?q=1");
    expect(image?.getAttribute("alt")).toBe("Chart");
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(view.querySelector("button")).toBeNull();
  });

  test("allowing one address does not allow the one a revised reply puts in its place", () => {
    const view = mount("![Chart](https://cdn.example.com/a.png)");
    act(() => view.querySelector("button")?.click());
    expect(view.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example.com/a.png");
    act(() => root?.render(<Markdown>{"![Chart](https://cdn.example.com/b.png?q=1)"}</Markdown>));
    expect(view.querySelector("img")).toBeNull();
    expect(view.querySelector("button")?.textContent).toBe("Show image from cdn.example.com");
  });

  test("an image this app serves loads at once, by path or by its full address", () => {
    // The app's own origin, as production serves it.
    const page = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM;
    const before = window.location.href;
    page.setURL("https://app.example.com/agent");
    try {
      const view = mount("![Chart](/api/artifacts/0b6f6f2e-6c64-4f1e-9d3c-1d2f3a4b5c6d/content)\n\n![Plot](https://app.example.com/api/uploads/7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/content)");
      expect([...view.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual([
        "/api/artifacts/0b6f6f2e-6c64-4f1e-9d3c-1d2f3a4b5c6d/content",
        "https://app.example.com/api/uploads/7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f/content",
      ]);
      expect(view.querySelector("button")).toBeNull();
    } finally {
      page.setURL(before);
    }
  });
});
