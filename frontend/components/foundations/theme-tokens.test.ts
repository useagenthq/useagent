import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { THEME_OPTIONS } from "../shell/theme-menu";

type TokenMap = Record<string, string>;

const fixtureRoot = process.env.THEME_TOKENS_FIXTURE_ROOT;
const fixtureUrl = (rel: string): URL =>
  fixtureRoot ? pathToFileURL(resolve(fixtureRoot, rel)) : new URL(`../../${rel}`, import.meta.url);
export const THEME_FILES = [
  "light",
  "dark",
  "dusk",
  "aura",
  "harbor",
  "phosphor",
  "sakura",
  "slate",
  "ember",
  "neobrutal",
  "phosphor-light",
  "sakura-night",
] as const;
const themeFiles = THEME_FILES.map((theme) => ({
  theme,
  source: readFileSync(fixtureUrl(`styles/themes/${theme}.css`), "utf8"),
}));
const globalsBase = readFileSync(fixtureUrl("app/globals.css"), "utf8");
const globals = [
  ...themeFiles.map(({ source }) => source),
  globalsBase,
].join("\n");
const themeCss = readFileSync(fixtureUrl("styles/theme.css"), "utf8");
const tailwindThemeCss = readFileSync(fixtureUrl("node_modules/tailwindcss/theme.css"), "utf8");
const readSource = (rel: string): string => readFileSync(fixtureUrl(rel), "utf8");

const extractBlock = (selector: string, source = globals): string => {
  const start = source.indexOf(selector);
  if (start === -1) throw new Error(`missing ${selector} token block`);

  const open = source.indexOf("{", start);
  if (open === -1) throw new Error(`missing opening brace for ${selector}`);

  let depth = 0;
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;
    if (depth === 0) return source.slice(open + 1, index);
  }

  throw new Error(`missing closing brace for ${selector}`);
};

const extractBlocks = (selector: string): string[] => {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < globals.length) {
    const start = globals.indexOf(selector, cursor);
    if (start === -1) break;
    const open = globals.indexOf("{", start);
    if (open === -1) break;
    let depth = 0;
    for (let index = open; index < globals.length; index++) {
      const char = globals[index];
      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;
      if (depth === 0) {
        blocks.push(globals.slice(open + 1, index));
        cursor = index + 1;
        break;
      }
    }
  }
  return blocks;
};

const parseTokens = (block: string): TokenMap => {
  const tokens: TokenMap = {};
  for (const line of block.split("\n")) {
    const match = line.match(/^\s*(--[\w-]+):\s*([^;]+);/);
    if (match?.[1] && match[2]) tokens[match[1]] = match[2].trim();
  }
  return tokens;
};

const resolveToken = (tokens: TokenMap, name: string): string => {
  const value = tokens[name];
  if (!value) throw new Error(`missing token ${name}`);

  const reference = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  return reference ? resolveToken(tokens, reference) : value;
};

const lightTokens = parseTokens(extractBlock(":root,"));
const darkTokens = parseTokens(extractBlock(".dark {"));
const duskTokens = parseTokens(extractBlock(".dusk {"));
const tailwindPrimitives = parseTokens(extractBlock("@theme default", tailwindThemeCss));
const themePrimitives = parseTokens(extractBlock("\n@theme {", themeCss));
// theme.css opens with a comment that quotes these selectors, so anchor at line start.
const lightSemantic = parseTokens(extractBlock("\n:root {", themeCss));
const darkSemantic = parseTokens(extractBlock("\n.dark {", themeCss));

/** The un-layered per-theme overlay (the block that carries the component
 *  tokens), as opposed to the layered ramp block with the same selector. */
const componentOverlay = (selector: string): TokenMap => {
  const overlay = extractBlocks(selector)
    .map(parseTokens)
    .find((tokens) => tokens["--color-text-tertiary"]);
  if (!overlay) throw new Error(`missing ${selector} component overlay`);
  return overlay;
};

const extractSelectorList = (selector: string): string => {
  const selectorIndex = globals.indexOf(selector);
  if (selectorIndex === -1) throw new Error(`missing ${selector} rule`);

  const previousClose = globals.lastIndexOf("}", selectorIndex);
  const open = globals.indexOf("{", selectorIndex);
  if (open === -1) throw new Error(`missing opening brace for ${selector}`);

  return globals.slice(previousClose + 1, open);
};

const expectSharedDarkRuleIncludesDusk = (darkSelector: string, duskSelector: string): void => {
  expect(extractSelectorList(darkSelector)).toContain(duskSelector);
};

/** The light themes in the theme menu. Every other theme there is dark, so a theme
 *  added to THEME_OPTIONS is checked as dark unless it is listed here. */
const LIGHT_THEMES = new Set(["light", "phosphor-light", "sakura", "neobrutal"]);

const darkThemeSelectors = (): string[] => {
  const values: string[] = THEME_OPTIONS.map((theme) => theme.value);
  for (const light of LIGHT_THEMES) expect(values).toContain(light);
  return values.filter((value) => !LIGHT_THEMES.has(value)).map((value) => `.${value}`);
};

const tokensForDarkTheme = (selector: string): TokenMap => {
  const blocks = extractBlocks(`${selector} {`).map(parseTokens);
  const ramp = blocks.find((tokens) => tokens["--neutral-50"]);
  if (!ramp) throw new Error(`missing ${selector} ramp`);
  return {
    ...tailwindPrimitives,
    ...themePrimitives,
    ...lightSemantic,
    ...(selector === ".dark" ? darkSemantic : {}),
    ...ramp,
    ...componentOverlay(`${selector} {`),
  };
};

const namedOverlaySelectors = (): string[] => {
  const themeValues = new Set(THEME_OPTIONS.map((theme) => theme.value));
  return [...globals.matchAll(/^\.([\w-]+) \{$/gm)]
    .map((match) => match[1])
    .filter((value): value is string => Boolean(value) && value !== "dark" && themeValues.has(value))
    .filter((value, index, values) => values.indexOf(value) === index)
    .filter((value) =>
      extractBlocks(`.${value} {`)
        .map(parseTokens)
        .some((tokens) => tokens["--color-text-tertiary"]),
    )
    .map((value) => `.${value}`);
};

const tokensForTheme = (selector: ":root" | string): TokenMap => {
  if (selector === ":root") {
    return {
      ...tailwindPrimitives,
      ...themePrimitives,
      ...lightTokens,
      ...lightSemantic,
    };
  }
  return tokensForDarkTheme(selector);
};

describe("shared theme tokens", () => {
  test("every theme token file exists and contributes its token blocks", () => {
    expect(themeFiles).toHaveLength(THEME_FILES.length);
    expect(THEME_FILES.toSorted()).toEqual(
      THEME_OPTIONS.map(({ value }) => value).toSorted(),
    );
    expect(
      [...globalsBase.matchAll(/@import '\.\.\/styles\/themes\/([\w-]+)\.css';/g)].map(
        (match) => match[1],
      ),
    ).toEqual([...THEME_FILES]);
    for (const { theme, source } of themeFiles) {
      expect(source.length, `${theme}.css must not be empty`).toBeGreaterThan(0);
      const selector = theme === "light" ? ":root" : `.${theme}`;
      expect(source.match(new RegExp(`${selector.replace(".", "\\.")}\\s*[,\\{]`, "g"))?.length ?? 0, `${theme}.css blocks`).toBeGreaterThanOrEqual(1);
      if (theme !== "light") {
        expect(source.match(new RegExp(`\\.${theme}\\s*\\{`, "g"))?.length ?? 0, `${theme}.css ramp and overlay`).toBeGreaterThanOrEqual(2);
      }
    }
    expect(themeFiles[0]?.source).toContain(":root,\n  .theme-light {");
  });

  test("ghost buttons stay unfilled and readable in every theme", () => {
    const namedOverlays = namedOverlaySelectors();
    const ghostTokens = {
      "--color-button-ghost-background": "transparent",
      "--color-button-ghost-hover":
        "color-mix(in srgb, var(--color-text-primary) 12%, transparent)",
      "--color-button-ghost-active":
        "color-mix(in srgb, var(--color-text-primary) 20%, transparent)",
      "--color-button-ghost-disabled": "transparent",
      "--color-button-ghost-foreground": "var(--color-text-secondary)",
      "--color-button-ghost-disabled-foreground": "var(--color-text-disabled)",
    } as const;
    expect(namedOverlays.length).toBeGreaterThan(0);
    expect(namedOverlays.toSorted()).toEqual(
      THEME_OPTIONS.map((theme) => theme.value)
        .filter((value) => value !== "light" && value !== "dark")
        .map((value) => `.${value}`)
        .toSorted(),
    );

    for (const selector of [".dark", ...namedOverlays]) {
      const overlay = componentOverlay(`${selector} {`);
      for (const [token, value] of Object.entries(ghostTokens)) {
        expect(overlay[token], `${selector} must declare ${token}`).toBe(value);
      }
    }

    for (const selector of [":root", ".dark", ...namedOverlays]) {
      const tokens = tokensForTheme(selector);
      expect(resolveToken(tokens, "--color-button-ghost-background"), selector).toBe(
        "transparent",
      );
      expect(resolveToken(tokens, "--color-button-ghost-foreground"), selector).toBe(
        resolveToken(tokens, "--color-text-secondary"),
      );
      expect(resolveToken(tokens, "--color-button-ghost-disabled"), selector).toBe(
        "transparent",
      );
      expect(resolveToken(tokens, "--color-button-ghost-disabled-foreground"), selector).toBe(
        resolveToken(tokens, "--color-text-disabled"),
      );
      expect(
        opaqueColor(tokens, "--color-button-ghost-disabled-foreground"),
        `${selector} disabled ghost must be dimmer than enabled`,
      ).not.toBe(opaqueColor(tokens, "--color-button-ghost-foreground"));

      const restingForeground = opaqueColor(tokens, "--color-button-ghost-foreground");
      const interactiveForeground = opaqueColor(tokens, "--color-text-primary");
      const hover = cssColor(tokens, "--color-button-ghost-hover");
      const active = cssColor(tokens, "--color-button-ghost-active");
      expect(hover.alpha, `${selector} hover alpha`).toBe(0.12);
      expect(active.alpha, `${selector} active alpha`).toBe(0.2);

      for (const surfaceToken of [
        "--color-background-full",
        "--color-background-primary-default",
        "--color-background-secondary-default",
      ]) {
        const surface = opaqueColor(tokens, surfaceToken);
        const hoverSurface = mix(hover.hex, hover.alpha, surface);
        const activeSurface = mix(active.hex, active.alpha, surface);
        expect(hoverSurface, `${selector} hover on ${surfaceToken}`).not.toBe(surface);
        expect(activeSurface, `${selector} active on ${surfaceToken}`).not.toBe(hoverSurface);
        expect(
          contrast(restingForeground, surface),
          `${selector} resting ghost foreground on ${surfaceToken}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(interactiveForeground, hoverSurface),
          `${selector} hover ghost foreground on ${surfaceToken}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(interactiveForeground, activeSurface),
          `${selector} active ghost foreground on ${surfaceToken}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("light theme maps the achromatic neutral ramp through the legacy semantic tokens", () => {
    expect(lightTokens["--neutral-950"]).toBe("0 0% 3.92%");
    expect(lightTokens["--neutral-200"]).toBe("0 0% 92.16%");
    expect(lightTokens["--neutral-100"]).toBe("0 0% 96.08%");
    expect(lightTokens["--neutral-50"]).toBe("0 0% 96.86%");
    expect(lightTokens["--neutral-0"]).toBe("0 0% 100%");
    expect(lightTokens["--blue-500"]).toBe("216.23 100% 58.43%");

    expect(lightTokens["--primary-base"]).toBe("var(--blue-500)");
    expect(lightTokens["--bg-white-0"]).toBe("var(--neutral-0)");
    expect(lightTokens["--bg-weak-50"]).toBe("var(--neutral-100)");
    expect(lightTokens["--text-strong-950"]).toBe("var(--neutral-950)");
    expect(lightTokens["--text-sub-600"]).toBe("var(--neutral-500)");
    expect(lightTokens["--stroke-soft-200"]).toBe("var(--neutral-200)");
    expect(lightTokens["--success-dark"]).toBe("var(--green-950)");
    expect(lightTokens["--feature-base"]).toBe("var(--purple-500)");
    expect(resolveToken(lightTokens, "--bg-weak-50")).toBe("0 0% 96.08%");
    expect(resolveToken(lightTokens, "--stroke-soft-200")).toBe("0 0% 92.16%");

    expect(contrast("#0a0a0a", "#f7f7f7")).toBeGreaterThanOrEqual(7);
  });

  test("light secondary and tertiary text clear AA on every light surface", () => {
    // Both tiers carry real text (nav rows, section labels, times, captions,
    // secondary button labels, placeholders), so they must pass on the canvas
    // (#f7f7f7), the panel fill (#f5f5f5, background-secondary-default), the
    // white cards and the #ebebeb field fill, not just the white panels.
    expect(lightSemantic["--color-text-secondary"]).toBe("var(--color-neutral-600)");
    expect(lightSemantic["--color-text-tertiary"]).toBe("#666666");
    expect(lightSemantic["--color-text-placeholder"]).toBe("var(--color-text-tertiary)");
    for (const surface of ["#ffffff", "#fafafa", "#f7f7f7", "#f5f5f5", "#ebebeb"]) {
      expect(contrast("#525252", surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#666666", surface)).toBeGreaterThanOrEqual(4.5);
    }
    // Tertiary icons clear the 3:1 non-text floor on the same surfaces.
    expect(lightSemantic["--color-foreground-icon-tertiary"]).toBe("var(--color-neutral-500)");
    for (const surface of ["#ffffff", "#f5f5f5", "#ebebeb"]) {
      expect(contrast("#737373", surface)).toBeGreaterThanOrEqual(3);
    }
    // Keyboard hint: neutral-700 on the neutral-300 key cap.
    expect(lightSemantic["--color-kbd-foreground"]).toBe("var(--color-neutral-700)");
    expect(contrast("#404040", "#d4d4d4")).toBeGreaterThanOrEqual(4.5);
  });

  test("accent-as-text uses the text-accent token and clears AA in light and dark", () => {
    expect(lightSemantic["--color-text-accent"]).toBe("var(--color-accent-600)");
    expect(darkSemantic["--color-text-accent"]).toBe("var(--color-accent-300)");
    for (const selector of [".dusk {", ".aura {", ".harbor {", ".phosphor {", ".slate {", ".sakura-night {"]) {
      expect(componentOverlay(selector)["--color-text-accent"]).toBe("var(--color-accent-300)");
    }
    // accent-600 (#155dfc) on the light panel fill; accent-300 (#8ec5ff) on the
    // dark, dusk and harbor panels.
    expect(contrast("#155dfc", "#f5f5f5")).toBeGreaterThanOrEqual(4.5);
    for (const panel of ["#262626", "#2e2e2e", "#1f212d", "#1c1f24"]) {
      expect(contrast("#8ec5ff", panel)).toBeGreaterThanOrEqual(4.5);
    }
    const pillTab = readSource("components/base/tabs/pill-tab.tsx");
    expect(pillTab).toContain("text-text-accent");
    expect(pillTab).not.toContain("text-accent-500");
  });

  test("dark theme maps the achromatic graphite ramp through the legacy semantic tokens", () => {
    // The measured achromatic graphite ladder (canvas #121212, panel #262626)
    // - matches the reference neutral ramp, zero hue tint in surfaces.
    expect(resolveToken(darkTokens, "--bg-white-0")).toBe("0 0% 14.9%");
    expect(resolveToken(darkTokens, "--bg-weak-50")).toBe("0 0% 9.02%");
    expect(resolveToken(darkTokens, "--bg-soft-200")).toBe("0 0% 9.02%");
    expect(resolveToken(darkTokens, "--bg-sub-300")).toBe("0 0% 18.04%");

    expect(resolveToken(darkTokens, "--text-strong-950")).toBe("0 0% 98.04%");
    expect(resolveToken(darkTokens, "--text-sub-600")).toBe("0 0% 63.14%");
    expect(resolveToken(darkTokens, "--text-soft-400")).toBe("0 0% 45.1%");
    expect(resolveToken(darkTokens, "--text-disabled-300")).toBe("0 0% 25.1%");

    expect(resolveToken(darkTokens, "--stroke-soft-200")).toBe("0 0% 20%");
    expect(resolveToken(darkTokens, "--stroke-sub-300")).toBe("0 0% 25.1%");
    expect(resolveToken(darkTokens, "--primary-base")).toBe("216.23 100% 58.43%");
    expect(resolveToken(darkTokens, "--verified-dark")).toBe("202.15 100% 74.51%");
    expect(resolveToken(darkTokens, "--success-dark")).toBe("88.8 50.51% 61.18%");
    expect(resolveToken(darkTokens, "--error-dark")).toBe("348.84 88.97% 71.57%");

    // WCAG AA on the actual graphite surfaces: primary and muted text against
    // the page backdrop (#121212), panel (#262626), and raised (#2e2e2e) steps.
    expect(contrast("#fafafa", "#121212")).toBeGreaterThanOrEqual(7);
    expect(contrast("#fafafa", "#262626")).toBeGreaterThanOrEqual(7);
    expect(contrast("#a1a1a1", "#121212")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#a1a1a1", "#262626")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#a1a1a1", "#2e2e2e")).toBeGreaterThanOrEqual(4.5);
  });

  test("Dusk keeps its legacy canvas and uses its actual primary accent", () => {
    expect(resolveToken(duskTokens, "--bg-white-0")).toBe("231.43 18.42% 14.9%");
    expect(resolveToken(duskTokens, "--primary-base")).toBe("216.23 100% 58.43%");
    // Muted text (#9499b7) keeps headroom over 5:1 on the raised panel #252838,
    // and the kbd cap sits on the neutral-500 step so the hint clears AA.
    expect(duskTokens["--neutral-200"]).toBe("232.11 19.39% 65%");
    expect(contrast("#9499b7", "#252838")).toBeGreaterThanOrEqual(5);
    expect(componentOverlay(".dusk {")["--color-kbd-background"]).toBe("hsl(var(--neutral-500))");
    expect(contrast("#b1b8da", "#3c4260")).toBeGreaterThanOrEqual(4.5);

    const swatchTokens = parseTokens(extractBlock(".theme-swatch-dusk {"));
    expect(swatchTokens["--swatch-canvas"]).toBe("#1f212d");
    expect(swatchTokens["--swatch-accent"]).toBe("#2b7fff");
  });

  test("Dusk participates in every shared dark-theme behavior", () => {
    expectSharedDarkRuleIncludesDusk(".dark,", ".dusk");
    expectSharedDarkRuleIncludesDusk(".dark .bg-halftone,", ".dusk .bg-halftone");
    // Dusk deliberately leaves the shared shiki swap: its ramp is Tokyo Night,
    // so it carries a dedicated `--shiki-dusk` palette rule instead.
    expect(extractSelectorList(".dusk .shiki,")).toContain(".dusk .shiki span");
    expect(extractBlock(".dusk .shiki,")).toContain("var(--shiki-dusk)");
    expectSharedDarkRuleIncludesDusk("html.dark,", "html.dusk");
    expectSharedDarkRuleIncludesDusk(".dark .theme-logo-light,", ".dusk .theme-logo-light");
    expectSharedDarkRuleIncludesDusk(".dark .theme-asset-light,", ".dusk .theme-asset-light");
    expectSharedDarkRuleIncludesDusk(".dark .theme-logo-dark,", ".dusk .theme-logo-dark");
    expectSharedDarkRuleIncludesDusk(".dark .theme-asset-dark,", ".dusk .theme-asset-dark");
    expectSharedDarkRuleIncludesDusk(
      ".dark .bui-agent-thinking-stars,",
      ".dusk .bui-agent-thinking-stars",
    );

    for (const shadow of [
      "2xs",
      "xs",
      "sm",
      "md",
      "lg",
      "xl",
      "card",
      "dropdown",
      "sidebar",
      "waitlist",
    ]) {
      expectSharedDarkRuleIncludesDusk(`.dark .shadow-${shadow},`, `.dusk .shadow-${shadow}`);
    }
  });

  test("Dusk status chips clear AA on the raised panel", () => {
    // Chip text sits on a 12% tint of itself over the raised panel (#252838).
    // The ramp's 24% alpha put red / purple / yellow under 4.5:1.
    // `.dusk {` appears twice (ramp block, then component overlay): take the
    // overlay, the block that actually defines the status tokens.
    const duskComponentTokens = extractBlocks(".dusk {")
      .map(parseTokens)
      .find((tokens) => tokens["--color-status-lime-background"]);
    expect(duskComponentTokens).toBeDefined();
    const panel = "#252838";
    const blend = (hex: string, alpha: number): string => {
      const channel = (offset: number): string => {
        const fg = parseInt(hex.slice(offset, offset + 2), 16);
        const bg = parseInt(panel.slice(offset, offset + 2), 16);
        return Math.round(fg * alpha + bg * (1 - alpha)).toString(16).padStart(2, "0");
      };
      return `#${channel(1)}${channel(3)}${channel(5)}`;
    };
    for (const [token, hex] of [
      ["--color-status-lime-background", "#9ece6a"],
      ["--color-status-rose-background", "#f7768e"],
      ["--color-status-yellow-background", "#e0af68"],
      ["--color-status-blue-background", "#8ec5ff"],
      ["--color-status-cyan-background", "#7dcfff"],
      ["--color-status-purple-background", "#bb9af7"],
    ] as const) {
      expect(duskComponentTokens?.[token]).toMatch(/\/ 12%\)$/);
      expect(contrast(hex, blend(hex, 0.12))).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("every dark theme keeps status chips and focus rings above their contrast floors", () => {
    const selectors = darkThemeSelectors();
    const failures: string[] = [];
    expect(selectors.length).toBeGreaterThan(0);
    for (const required of [".aura", ".slate", ".ember", ".sakura-night"]) {
      expect(selectors).toContain(required);
    }

    for (const selector of selectors) {
      expect(
        extractBlocks(`${selector} {`).length,
        `${selector} has no CSS block`,
      ).toBeGreaterThan(0);
      const tokens = tokensForDarkTheme(selector);
      const raised = opaqueColor(tokens, "--color-background-primary-default");
      const statusTextTokens = Object.keys(tokens).filter((token) =>
        /^--color-status-[\w-]+-text$/.test(token),
      );
      expect(statusTextTokens.length, `${selector} has no status chip text tokens`).toBeGreaterThan(0);

      for (const textToken of statusTextTokens) {
        const backgroundToken = textToken.replace(/-text$/, "-background");
        expect(tokens[backgroundToken], `${selector} lacks ${backgroundToken}`).toBeDefined();
        const text = opaqueColor(tokens, textToken);
        const fill = cssColor(tokens, backgroundToken);
        const compositedFill = fill.alpha === 1 ? fill.hex : mix(fill.hex, fill.alpha, raised);
        const ratio = contrast(text, compositedFill);
        if (ratio < 4.5) {
          failures.push(`${selector} ${textToken} on ${backgroundToken}: ${ratio.toFixed(2)}:1`);
        }
      }

      const focusRing = opaqueColor(tokens, "--color-border-focus-ring");
      for (const surfaceToken of [
        "--color-background-full",
        "--color-background-primary-default",
        "--color-background-secondary-default",
      ]) {
        const ratio = contrast(focusRing, opaqueColor(tokens, surfaceToken));
        if (ratio < 3) {
          failures.push(`${selector} focus ring on ${surfaceToken}: ${ratio.toFixed(2)}:1`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  test("primary CTA label preserves readable contrast", () => {
    // White label on the primary CTA gradient's darker stop (blue-600 #155dfc).
    expect(contrast("#ffffff", "#155dfc")).toBeGreaterThanOrEqual(4.5);
  });

  test("navigation rows stay readable without an accent fill", () => {
    // The selected sidebar and settings-rail rows used an accent gradient with
    // a white label; since 2026-09-11 they share the hover surface with primary
    // text, and selection carries weight because that surface is one step from
    // the rail (neutral-200 on neutral-100 in light, neutral-700 on neutral-800
    // in dark) and identical to hover.
    for (const rel of ["components/shell/sidebar-nav.tsx", "app/(workspace)/settings/settings-rail.tsx"]) {
      const source = readSource(rel);
      expect(source).toContain("bg-background-secondary-hover font-semibold text-text-primary");
      expect(source).not.toContain("from-accent-");
      expect(source).not.toContain("shadow-nav-selected");
    }
    // Primary text on the selected pill, light (#0a0a0a on #ebebeb) and dark (#fafafa on #2e2e2e).
    expect(contrast("#0a0a0a", "#ebebeb")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#fafafa", "#2e2e2e")).toBeGreaterThanOrEqual(4.5);
    // Idle icons use the idle label colour, text-secondary, which clears the 3:1
    // non-text floor on the rail where the icon-tertiary grey (#a1a1a1) did not.
    for (const rel of ["components/shell/sidebar-nav.tsx", "components/shell/app-sidebar-frame.tsx"]) {
      const source = readSource(rel);
      expect(source).not.toContain("text-foreground-icon-tertiary");
    }
    expect(lightSemantic["--color-text-secondary"]).toBe("var(--color-neutral-600)");
    expect(contrast("#525252", "#f5f5f5")).toBeGreaterThanOrEqual(3);
    expect(contrast("#a1a1a1", "#f5f5f5")).toBeLessThan(3);
    // Sakura and Phosphor light re-point text-secondary to their own neutral-500.
    expect(contrast("#8a6675", "#fbf3f5")).toBeGreaterThanOrEqual(3);
    expect(contrast("#4e7358", "#f2f8f3")).toBeGreaterThanOrEqual(3);
    expect(contrast("#d4d4d4", "#262626")).toBeGreaterThanOrEqual(3);
  });

  test("the backend-unreachable warning icon clears non-text contrast on its panel", () => {
    const source = readSource("components/shared/backend-unreachable.tsx");
    expect(source).toContain("text-status-yellow-text");
    expect(source).not.toContain("text-warning-base");
    expect(lightSemantic["--color-status-yellow-text"]).toBe("var(--color-yellow-800)");
    expect(darkSemantic["--color-status-yellow-text"]).toBe("var(--color-yellow-500)");
    expect(lightSemantic["--color-background-secondary-default"]).toBe(
      "var(--color-neutral-100)",
    );
    expect(darkSemantic["--color-background-secondary-default"]).toBe(
      "var(--color-neutral-900)",
    );
    // yellow-800 (#894b00) on neutral-100 (#f5f5f5), and yellow-500
    // (#f0b100) on neutral-900 (#171717).
    expect(contrast("#894b00", "#f5f5f5")).toBeGreaterThanOrEqual(3);
    expect(contrast("#f0b100", "#171717")).toBeGreaterThanOrEqual(3);
  });

  test("every standalone dark overlay defines the same component token set as Dusk", () => {
    // Harbor once lacked the eleven accent overrides, so accent tints fell
    // through to the light pastels. Midnight (.dark) is excluded on purpose:
    // it inherits theme.css's .dark block and only re-points neutral slots.
    const dusk = componentOverlay(".dusk {");
    const expected = Object.keys(dusk).filter(
      (key) => key.startsWith("--color-") || key.startsWith("--gradient-"),
    );
    for (const selector of [".aura {", ".harbor {", ".phosphor {", ".slate {", ".sakura-night {"]) {
      const overlay = componentOverlay(selector);
      const missing = expected.filter((key) => !(key in overlay));
      expect(missing, `${selector} is missing ${missing.join(", ")}`).toEqual([]);
    }
    // Harbor's interactive blue stays the standard ramp (a settled decision),
    // so its accent stops must not reference the periwinkle legacy --blue-* vars.
    const harbor = componentOverlay(".harbor {");
    for (const stop of [300, 400, 500, 600, 700, 800, 900, 950]) {
      expect(harbor[`--color-accent-${stop}`]).toBe(`var(--color-blue-${stop})`);
    }
  });

  test("status chips have an orange pair in every theme", () => {
    expect(lightSemantic["--color-status-orange-background"]).toBe("var(--color-orange-200)");
    expect(lightSemantic["--color-status-orange-text"]).toBe("var(--color-orange-800)");
    expect(darkSemantic["--color-status-orange-text"]).toBe("var(--color-orange-500)");
    for (const selector of [".dusk {", ".aura {", ".harbor {", ".phosphor {", ".slate {", ".sakura-night {"]) {
      expect(componentOverlay(selector)["--color-status-orange-text"]).toBeDefined();
    }
    // orange-800 (#9f2d00) on orange-200 (#ffd6a8) in light.
    expect(contrast("#9f2d00", "#ffd6a8")).toBeGreaterThanOrEqual(4.5);
    expect(readSource("components/base/badges/chip.tsx")).toContain("bg-status-orange-background text-status-orange-text");
  });

  test("Light Green uses AA-readable tertiary text on its mint canvas", () => {
    const blocks = extractBlocks(".phosphor-light {").map(parseTokens);
    const semantic = blocks.find((tokens) => tokens["--color-text-tertiary"]);
    expect(semantic?.["--color-text-tertiary"]).toBe("hsl(var(--neutral-500))");
    expect(contrast("#4e7358", "#f2f8f3")).toBeGreaterThanOrEqual(4.5);
  });

  test("Neobrutal reads as black on its cool canvas and keeps AA on every fill", () => {
    const blocks = extractBlocks(".neobrutal {").map(parseTokens);
    const ramp = blocks.find((tokens) => tokens["--neutral-950"]);
    expect(ramp?.["--neutral-950"]).toBe("0 0% 0%");
    const semantic = blocks.find((tokens) => tokens["--color-border-button-default"]);
    expect(semantic?.["--color-border-button-default"]).toBe("hsl(var(--neutral-950))");
    expect(semantic?.["--color-background-secondary-hover"]).toBe("hsl(var(--blue-300))");
    expect(semantic?.["--shadow-card"]).toBe("4px 4px 0 0 hsl(var(--neutral-950))");
    // Text tiers and accent-as-text on the canvas (#dde9fd), the panel fill
    // (#ebf2fe) and the white cards; black labels on the main blue (#5294ff)
    // used for CTAs, selection and kbd.
    for (const surface of ["#dde9fd", "#ebf2fe", "#ffffff"]) {
      expect(contrast("#000000", surface)).toBeGreaterThanOrEqual(7);
      expect(contrast("#3d3d3d", surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#5b5f6a", surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrast("#2a58b8", surface)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast("#000000", "#5294ff")).toBeGreaterThanOrEqual(7);
  });

  test("a bar's track sits a step above the raised surface in every dark theme", () => {
    // The usage card's bars draw on a popover on the raised surface (neutral-700);
    // a track at the same step vanished in dark, so the dark overlays set it to
    // neutral-400. The light overlays keep their hairline neutral-200.
    for (const selector of [".dark {", ".dusk {", ".aura {", ".harbor {", ".phosphor {", ".slate {", ".sakura-night {"]) {
      const overlay = extractBlocks(selector).map(parseTokens).find((tokens) => tokens["--color-chart-track"]);
      expect(overlay?.["--color-chart-track"]).toBe("hsl(var(--neutral-400))");
      expect(overlay?.["--color-background-primary-default"] ?? "hsl(var(--neutral-700))").not.toBe(overlay?.["--color-chart-track"]);
    }
    for (const selector of [".phosphor-light {", ".sakura {"]) {
      const overlay = extractBlocks(selector).map(parseTokens).find((tokens) => tokens["--color-chart-track"]);
      expect(overlay?.["--color-chart-track"]).toBe("hsl(var(--neutral-200))");
    }
  });

  test("the work-log guide draws from the tertiary text token so it reads in light", () => {
    // The guide is a masked column filled with one token mixed over transparent.
    // The hairline token it used before is nearly the card colour in light
    // (about 1.1:1 on white); the tertiary text grey at 55% clears 2:1 on the
    // card in light (#666666 on white) and in dark (#a1a1a1 on #2e2e2e). The
    // sRGB mix below stands in for the oklab mix; the floor has room for the gap.
    const guide = globals.slice(globals.indexOf("@utility trace-guide"));
    const fill = guide.slice(0, guide.indexOf("mask-image"));
    expect(fill).toContain("color-mix(in oklab, var(--color-text-tertiary) 55%, transparent)");
    expect(fill).not.toContain("--color-border-button-default");
    expect(contrast(mix("#ebebeb", 0.7, "#ffffff"), "#ffffff")).toBeLessThan(1.2);
    expect(contrast(mix("#666666", 0.55, "#ffffff"), "#ffffff")).toBeGreaterThanOrEqual(2);
    expect(contrast(mix("#a1a1a1", 0.55, "#2e2e2e"), "#2e2e2e")).toBeGreaterThanOrEqual(2);
  });
});

/** `weight` of `over` laid on `under`, mixed per sRGB channel. */
const mix = (over: string, weight: number, under: string): string => {
  const channels = (hex: string) =>
    hex.slice(1).match(/.{2}/g)?.map((channel) => Number.parseInt(channel, 16)) ?? [];
  const top = channels(over);
  const base = channels(under);
  if (top.length !== 3 || base.length !== 3) throw new Error(`invalid hex colors ${over} ${under}`);
  return `#${top
    .map((value, index) =>
      Math.round(value * weight + (base[index] ?? 0) * (1 - weight))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
};

const contrast = (foreground: string, background: string): number => {
  const [foregroundLuminance, backgroundLuminance] = [foreground, background]
    .map(relativeLuminance)
    .toSorted((left, right) => right - left);

  if (foregroundLuminance === undefined || backgroundLuminance === undefined) {
    throw new Error("missing luminance");
  }

  return (foregroundLuminance + 0.05) / (backgroundLuminance + 0.05);
};

const relativeLuminance = (hex: string): number => {
  const rgb = hex
    .slice(1)
    .match(/.{2}/g)
    ?.map((channel) => Number.parseInt(channel, 16) / 255);

  if (rgb?.length !== 3) throw new Error(`invalid hex color ${hex}`);

  const [red, green, blue] = rgb.map((value) =>
    value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );

  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`invalid rgb color ${hex}`);
  }

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

const cssColor = (tokens: TokenMap, name: string): { hex: string; alpha: number } => {
  const value = tokens[name];
  if (!value) throw new Error(`missing token ${name}`);

  const reference = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  if (reference) return cssColor(tokens, reference);
  if (/^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(value)) {
    return { hex: Bun.color(value, "hex"), alpha: 1 };
  }

  const transparentMix = value.match(
    /^color-mix\(in srgb, var\((--[\w-]+)\) ([\d.]+)%, transparent\)$/,
  );
  if (transparentMix?.[1] && transparentMix[2]) {
    const color = cssColor(tokens, transparentMix[1]);
    return { hex: color.hex, alpha: color.alpha * (Number(transparentMix[2]) / 100) };
  }

  const hsl = value.match(/^hsl\((?:var\((--[\w-]+)\)|([\d.]+) ([\d.]+)% ([\d.]+)%)(?: \/ ([\d.]+)(%?))?\)$/);
  const oklch = value.match(/^oklch\(([\d.]+)% ([\d.]+) ([\d.]+|none)\)$/);
  if (oklch?.[1] && oklch[2] && oklch[3]) {
    return { hex: Bun.color(value, "hex"), alpha: 1 };
  }
  if (!hsl) throw new Error(`unsupported color ${name}: ${value}`);
  const channels = hsl[1] ? tokens[hsl[1]] : `${hsl[2]} ${hsl[3]}% ${hsl[4]}%`;
  if (!channels) throw new Error(`missing HSL channels for ${name}`);
  const parsedChannels = channels.match(/^([\d.]+) ([\d.]+)% ([\d.]+)%(?: \/ ([\d.]+)(%?))?$/);
  if (!parsedChannels?.[1] || !parsedChannels[2] || !parsedChannels[3]) {
    throw new Error(`unsupported HSL channels for ${name}: ${channels}`);
  }
  const alphaValue = hsl[5] ?? parsedChannels[4];
  const alphaUnit = hsl[6] ?? parsedChannels[5];
  return {
    hex: Bun.color(
      `hsl(${parsedChannels[1]} ${parsedChannels[2]}% ${parsedChannels[3]}%)`,
      "hex",
    ),
    alpha: alphaValue ? Number(alphaValue) / (alphaUnit === "%" ? 100 : 1) : 1,
  };
};

const opaqueColor = (tokens: TokenMap, name: string): string => {
  const color = cssColor(tokens, name);
  if (color.alpha !== 1) throw new Error(`${name} must be opaque`);
  return color.hex;
};

  test("the composer panel tokens are defined in light, dark and every component overlay", () => {
    // A theme without the overlay entry falls back to the light value, so the
    // tab, the add button and the tile border would go pale on a dark theme.
    const tokens = [
      "--color-composer-panel-tab-background",
      "--color-composer-panel-add-background",
      "--color-composer-panel-add-hover-background",
      "--color-composer-panel-tile-border",
    ];
    const overlays = [".dusk {", ".aura {", ".harbor {", ".phosphor {", ".slate {", ".sakura-night {", ".sakura {", ".phosphor-light {"];
    for (const token of tokens) {
      expect(lightSemantic[token], `light lacks ${token}`).toBeDefined();
      expect(darkSemantic[token], `dark lacks ${token}`).toBeDefined();
      for (const selector of overlays) {
        expect(componentOverlay(selector)[token], `${selector} lacks ${token}`).toBeDefined();
      }
    }
  });
