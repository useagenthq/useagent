import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The 44px touch target on coarse pointers (issue #345). One shared utility in
// app/globals.css, applied to each small control, so desktop density is unchanged.
const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

const CONTROLS = [
  "components/pro/running-footer.tsx",
  "components/session-ui/message-copy-button.tsx",
  "components/pro/queued-messages.tsx",
  "components/chat/chat-tabs.tsx",
  "components/chat/workspace-pane.tsx",
];

describe("tap-area touch target (frontend)", () => {
  test("the utility gives a 44px overlay only on coarse pointers", () => {
    const css = read("app/globals.css");
    const start = css.indexOf("@utility tap-area {");
    const problems: string[] = [];
    if (start === -1) {
      problems.push("no @utility tap-area in app/globals.css");
    } else {
      // The utility closes at the first column-zero brace after its opening line.
      const block = css.slice(start, css.indexOf("\n}\n", start));
      if (!block.includes("@media (pointer: coarse)")) problems.push("tap-area is not limited to @media (pointer: coarse)");
      if (!block.includes("&::after")) problems.push("tap-area has no &::after overlay");
      if (!/width:\s*2\.75rem/.test(block) || !/height:\s*2\.75rem/.test(block))
        problems.push("tap-area overlay is not 2.75rem (44px) square");
    }
    expect(problems).toEqual([]);
  });

  test("each small control uses the shared tap-area class", () => {
    const missing = CONTROLS.filter((rel) => !/["'`][^"'`]*\btap-area\b[^"'`]*["'`]/.test(read(rel)));
    expect(missing.map((rel) => `${rel} does not use tap-area`)).toEqual([]);
  });

  // A 44px target must not reach the control or region beside it, or a tap meant for that
  // neighbour stops a task, removes a queued message or closes a chat. These touch-only
  // spacings keep each target clear, measured by hit-testing at 390px in touch emulation.
  test("the touch-only spacing that keeps each target off its neighbours stays", () => {
    const SPACING: ReadonlyArray<readonly [string, string, string]> = [
      ["components/pro/running-footer.tsx", "pointer-coarse:min-h-9", "Stop clears the transcript above and the reply box below"],
      ["components/chat/chat-tabs.tsx", "pointer-coarse:ml-2", "a tab's close clears its title"],
      ["components/chat/chat-tabs.tsx", "pointer-coarse:self-stretch", "the tab strip does not clip the close target"],
      ["components/chat/workspace-pane.tsx", "pointer-coarse:ml-2.5", "a workspace tab's close clears its file name"],
      ["components/pro/queued-messages.tsx", "pointer-coarse:ml-1", "Remove clears Send now"],
      ["components/pro/queued-messages.tsx", "pointer-coarse:gap-2", "two rows' Remove targets do not overlap"],
    ];
    const missing = SPACING.filter(([rel, cls]) => !read(rel).includes(cls));
    expect(missing.map(([rel, cls, why]) => `${rel} lost ${cls} (${why})`)).toEqual([]);
  });
});
