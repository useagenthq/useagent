# Design ramp — UseAgent

The single reference for **type**, **radius**, **borders** and **surfaces**. Read before
adding any heading, card, row, or chrome. The house style is focused + soft (Vite+/composer
playbook): one compact display face against a neutral UI, generously rounded surfaces, and
borders that are barely-there hairlines.

These are the defaults of the standard themes. The shared tokens in `styles/theme.css`,
each theme's token ramp and overlay in `styles/themes/<theme>.css`, and any component
overlay rules in `app/globals.css` are authoritative:
a theme may change radius, stroke, shadow and heading weight (Neobrutal draws 2px strokes and
offset shadows on small radii, and sets heavier headings). Never hard-code a default to
defeat a theme.

---

## 1. Type

### The pairing

| Role | Face | Wiring | Why |
| ----------- | ------------------------ | --------------------------------------- | --- |
| **Display** | **Inter Tight** | `--font-display`, `next/font/google` | A compact, expressive companion to Inter for Vite+-style product heroes without a proprietary font dependency. |
| **UI / body** | **Inter** | `--font-sans`, applied to `<html>` | Neutral and highly readable at chat, navigation, form, table, and tool-output sizes. Tuned with `font-feature-settings: 'cv11','ss01','liga','calt'` + `text-rendering: optimizeLegibility` (set once on `<html>` in globals.css). |
| **Mono** | **JetBrains Mono** | `--font-mono` | Code, IDs and technical values. |


### When to use display vs sans

**The display face is a scalpel, not a paintbrush.** Use it for the top-level page
hero only. Everything else (section headings, card titles, nav, body, captions)
stays in the Inter scale. That contrast is the whole effect.

- ✅ Page hero `<h1>` → display ramp
- ❌ Section `<h2>`, card titles, sidebar labels → keep sans (`text-title-*`, `text-label-*`)

### The display ramp (globals.css `@utility`)

Each class sets Inter Tight + size + tuned tracking.

| Class | Size | Line / tracking | Use for |
| ----------------- | ----- | ------------------- | ------- |
| `text-display-lg` | 40px | 1.05 / -0.035em | Dedicated onboarding / welcome heroes |
| `text-display-md` | 32px | 1.10 / -0.03em | Primary page heroes (dashboard, agent/new) |
| `text-display-sm` | 24px | 1.15 / -0.025em | In-header page titles (runs, settings, knowledge) |
| `font-display` | any | — | Display family at a custom size |

Sweep migration: `text-title-h4` hero → `text-display-md`/`lg`; `text-title-h5` hero → `text-display-sm`.

### Sans hierarchy (BoardUI scale — styles/typography.css)

- **Headings / emphasis:** `text-title-1…3-medium`, `text-body-medium`, `text-body-2-medium` + `text-text-primary`
- **Body / secondary:** `text-body-regular`, `text-body-2-regular` + `text-text-secondary`
- **Captions / tertiary:** `text-caption-1-regular`, `text-caption-1-medium` + `text-text-tertiary`
- **Section labels:** `text-mono-label` + `text-text-tertiary` (sentence case in the sans; the name is historical)

Large title tokens (`title-h1…h4`) were tightened (~-0.02em) in `tailwind.config.ts`.

### UI-type refinement — @_heyrico "clean UI" blueprint (applied with Inter)

The blueprint calls for **SF Pro or closest**; Inter is already the app font, so the
refinement lands as three token-level rules:

- **Weights:** Inter **regular (400)** + **medium (500)** for UI text in the standard
 themes (`*-regular` = 400, `*-medium` = 500). A theme may set its own heading weight.
- **Tracking comes from the type tokens.** `<html>` keeps `letter-spacing: normal` (a fixed
 px value does not scale); the body and body-2 tokens set 0, the caption tokens +0.15px, and
 the display ramp its own em-based tracking. Do not add `tracking-*` to UI text.
- **UI size scale = 12 / 13 / 14 / 24px.** 12px → captions and meta (`text-caption-1-*`),
 13px → body text and rows, menus and popovers included (`text-body-2-*`), 14px → chrome and
 default controls (`text-body-*`), 24px → a page title (`text-title-1-*`, or the
 `text-display-sm` hero). Keep UI text inside this range, always through these tokens; the
 legacy `label-*` / `paragraph-*` scale in `tailwind.config.ts` is for old code only.

### Text hierarchy — three grays on the semantic ladder

The blueprint's light-mode ink ladder (#292929 strong / #5D5D5D mid / #9E9E9E muted) is a
**relationship**, not a set of hexes to paste into a dark theme. That relationship already
lives in the BoardUI semantic text tokens — map onto them, never hard-code the hexes:

| Blueprint role | Token | Light ≈ ratio | Dark (inverted) |
| --------------------- | ----------------------- | ------------------- | -------------------- |
| **Strong** (#292929) | `text-text-primary` | near-black ~13–16:1 | white |
| **Mid** (#5D5D5D) | `text-text-secondary` | #525252, ~7:1 | lighter grey |
| **Muted** (#9E9E9E) | `text-text-tertiary` | #666666, 4.8 to 5.7:1 | dimmer grey |

The muted step is deeper than the blueprint's #9E9E9E on purpose: tertiary carries real
text (section labels, relative times, captions, secondary button labels, placeholders), so
it clears AA on every light surface it lands on, including the #ebebeb field fill. `.dark`
re-anchors the ladder so the same three steps read on the dark canvas. Rule: strong → sub →
soft for primary → secondary → tertiary. Don't flatten two tiers into one; don't invent a
fourth gray.

---

## 2. Radius (blueprint: one card radius, 8px nav, pill CTAs)

Match `components/chat` — do not diverge.

| Surface | Radius | Tailwind class |
| -------------------------------------------------- | --------------- | ---------------- |
| Cards, list rows, panels, composer, heroes | **16px** | `rounded-2xl` |
| Navigation elements (sidebar rows, tab pills, icon-chrome) | **8px** | `rounded-lg` |
| CTAs / buttons | **pill** (full) | `rounded-full` |
| Inner inputs / small chrome | 12px | `rounded-xl` |
| Chips / avatars / status dots | full | `rounded-full` |

Notes:
- **One card radius: `rounded-2xl` (16px)** for every page-level card, list row, panel, AND the
 large composer/hero surfaces. The old 24px (`rounded-3xl`) and 28px (`rounded-[28px]`) tiers
 are retired — the blueprint flattens them to a single 16px so surfaces read uniform.
- Floating menus/popovers also stay `rounded-2xl` (16px) — same as cards now.
- **Nav elements are `rounded-lg` (8px)** — sidebar rows, top-nav tab pills, header icon
 buttons. Already the shell default; keep it there.
- **CTAs/buttons are pill.** Pass `className="rounded-full"` on the base `<Button>` call
 site (tailwind-merge lets it win over the component's default radius). Every product CTA
 carries it.
- Don't reach below `rounded-lg` for interactive controls; `rounded-md` is for tiny inline
 chrome (progress bars, code chips) only.

---

## 3. Borders (barely-there hairlines)

Elevation comes from **background step + shadow**, not from stroke weight.

- Static chrome uses a **single hairline**: `border border-border-button-default` (or `ring-1 ring-inset ring-border-button-default`).
- **Never** `border-2` / `ring-2` for static chrome. (`focus-visible:ring-2` for keyboard focus is fine — it's not static.)
- Do **not** re-brighten the dark border tokens. The global dark ramp already dims them
 so borders read as faint hairlines on the dark canvas. Lean on `bg-*` elevation +
 `shadow-card`/`shadow-sm`/`shadow-md` for separation instead.

---

## 4. Surfaces (the elevation ladder)

One ladder, the same in every theme (each theme sets the values):

| Role | Utility |
| --- | --- |
| Page canvas | `bg-background-full` |
| Panel, card, composer | `bg-background-primary-default` |
| Chrome, inset, field fill | `bg-background-secondary-default` |
| Raised, active | `bg-background-tertiary-default` |
| Hovered or selected row | `bg-background-secondary-hover` |
| Hairline | `border-border-button-default` |
| Text | `text-text-primary` / `text-text-secondary` / `text-text-tertiary` |

The primary, secondary, tertiary and quaternary steps each have a `-hover` variant; primary
also has `-active` (`styles/theme.css`). Separate surfaces by the
background step first, a hairline second, a shadow for floating layers (menus, popovers,
dialogs). The default dark ladder's values and contrast are pinned by
`theme-tokens.test.ts`.

---

## Rhythm

- Muted secondary text = `text-text-secondary`; tertiary = `text-text-tertiary`. Don't flatten.
- **Icon sizes (blueprint):** navigation-row icons at **14px** (`size-3.5`); card leading icons
 at **20px** (`size-5`). Header/toolbar icon-buttons stay 20px (`size-5`).
- Verify every surface on both the dark canvas AND light mode.
