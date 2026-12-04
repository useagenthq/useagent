import { afterEach, beforeEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") GlobalRegistrator.register({ url: "http://localhost:3000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("./composer");

const realFetch = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  // The composer looks up who can be mentioned on mount; nothing answers here.
  globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  globalThis.fetch = realFetch;
});

test("with / typed, the reply box's aria-controls names the command list, not its heading", async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <Composer
        variant="compact"
        onSubmit={async () => {}}
        commands={[{ name: "review", description: "Review the diff" }]}
      />,
    ),
  );
  const textarea = host.querySelector("textarea");
  if (!textarea) throw new Error("the composer rendered no textarea");
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(textarea, "/");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const listbox = host.querySelector('[role="listbox"]');
  expect(listbox?.id).toBeTruthy();
  expect(textarea.getAttribute("aria-controls")).toBe(listbox?.id ?? "");
});
