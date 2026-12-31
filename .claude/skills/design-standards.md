---
name: design-standards
description: Read before any UI/design change in PulseCrease. The project's design system, hard rules and review checklist.
---

# Design standards — PulseCrease

The bar: a senior designer reviews every change and notices lazy or generic choices. Work inside the
existing design system; don't invent a parallel one. Details and component history are in
ARCHITECTURE.md › Styling conventions — read that section when touching shared components.

## System (already built — use it)

- **Files**: SCSS Modules per component (`*.module.scss`, start with `@use 'component' as *;`). Shared
  tokens and mixins: `frontend/scss/component.scss`; CSS custom properties and resets: `scss/global.scss`.
  No Tailwind, no Bootstrap, no inline styles (only `next/og` images use `style`).
- **Type**: Figtree `$font-sans` (body, labels) + Archivo `$font-display` (headings, scores);
  `$font-data` for tabular figures. Scale: `$fs-2xs` 11 … `$fs-2xl` 28, `$fs-h1`, `$fs-section`,
  `$fs-score`, `$fs-display`. No raw px font sizes.
- **Colour**: tokens only — outfield green `--signal` (fill behind `$signal-ink`) and `$signal-mark`
  (green as a mark: dots, strokes, focus), cherry `--wicket`, gold `--warn`, sky `--data`. Light
  "Outfield" is default, `data-theme="dark"` "Floodlights". No raw hex in modules (fixed colours: `$white`, `$black`, `$warn-ink`). WCAG AA:
  4.5:1 text, 3:1 marks and large text, in both themes.
- **Space and shape**: `$space-*` (4px grid), radii `$r-xs` 4 / `$r-sm` 8 / `$r-md` 14 / `$r-lg` 20 /
  `$r-pill`. Cards are `@include panel` (white card, `$shadow-1`). No random margins.
- **Signature element**: the home stage — deep-green scoreboard with `@include on-pitch` +
  `@include mown-stripes`. Keep everything else quiet around it; don't spread it elsewhere.
- **Breakpoints**: mobile first with `min-width` mixins: `sm` 576, `tablet` 768, `desktop` 1024,
  `wide` 1280, `xwide` 1440; `phone-only` / `mobile-only` to hide.
- **Mixins to reuse before writing CSS**: `heading`, `eyebrow` (sentence case), `chip`,
  `button-primary/secondary/ghost`, `icon-button`, `focus-ring`, `tap-area`, `truncate`, `scroll-x`,
  `scroll-fade`, `bleed-tabs`, `data-num`, `score-number`, `motion`, `visually-hidden`.
- **Shared components**: `Segmented` (pills), `FilterMenu` (heading dropdowns, desktop), `FilterSheet`
  (phone filters), `SectionHead` / `PageHeader` (`components/ui/Section.tsx`), `TableScroll`, `TeamBadge`, `MatchTile`, `UpcomingRail`,
  `ResultList`. Extend these instead of building look-alikes.

## Hard rules

- Phones first: check 360 / 390 px; nothing scrolls sideways; nothing important in a carousel that
  clips its last item; tables that overflow use `TableScroll` (scroll cue).
- Readable text never below `$fs-2xs` (11px); 9–10px only inside fixed-size badges.
- Touch targets ≥ 32px (use `tap-area` for small text links); inputs 16px on phones (no iOS zoom).
- Every interactive element has hover, `:focus-visible` (`focus-ring`), active and disabled states;
  loading states use skeletons, not spinners over content.
- Motion: subtle, purposeful, wrapped in `@include motion` (respects `prefers-reduced-motion`).
- A component that takes `className` must not also set the same property itself (two modules tie on
  specificity; build order picks the winner). Dynamic lookups end `?? ''`.

## Banned (remove on sight)

- Accent bars beside headings (`border-left` stripe or `::before` bar) and decorative thin rules.
- Tiny muted corner links ("View all", "Full schedule", "More →" at 10–12px).
- Explanatory or data-provenance captions beside labels; subtitles or page-header eyebrows that
  repeat or describe the page ("Every match", "Teams" over "International teams").
- 3D effects; the green on-pitch look on the match page header (it stays a home-stage signature).
- Per-component exceptions to the system. Every card shares one radius (`$r-md`) and padding, every
  control one height (`$control-h`), every section one heading size: consistency wins over a one-off.
- Generic AI defaults: hero + 3 cards, numbered 01/02/03 markers, scattered animation, raw
  framework looks, near-black + acid-green, cream + terracotta.

## Before handing off

Run the `ui-check` skill (`npm run lint:css`, `npm run ui:check`), then:


1. Does it look like it belongs to this site, in light and dark?
2. Phone (360) and desktop (1280) checked — no overflow, no clipping, no orphaned controls.
3. Tokens and mixins only — no raw hex, px font sizes or one-off spacing.
4. Remove one unnecessary thing.
