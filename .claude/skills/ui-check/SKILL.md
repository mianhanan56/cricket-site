---
name: ui-check
description: Verify a UI change in PulseCrease before handing off — design lint, layout checks and screenshots at phone/desktop in light/dark. Run after every change to SCSS or components.
---

# ui-check

Run after any change to `*.module.scss`, `scss/`, or a component's markup. Cheap first (text),
images only where needed.

## 1. Design lint (always)

```bash
cd frontend && npm run lint:css
```

Fix every error: hex → colour token, px font size → `$fs-*`, no `!important`, no accent bars. A
deliberate exception (fixed-size badge text, a display number sized to its box) gets
`// stylelint-disable-line declaration-property-value-disallowed-list` at the end of the line — only
then, never to silence a real miss.

## 2. Page checks (text report)

Needs a running site. Use the user's dev server on :3005 if it answers (`curl -s -o /dev/null -w
'%{http_code}' localhost:3005`). If not, **don't start `next dev` in `frontend/`** — use a scratch copy
(HANDOFF › Gotchas) on another port and pass `--base http://localhost:<port>`. If the network blocks
`*.workers.dev`, put `NEXT_PUBLIC_WORKER_URL=https://pulsecrease.vercel.app/api/worker` in the copy's
`.env.local`.

```bash
cd frontend && npm run ui:check -- /route1 /route2 --no-shots
```

Defaults: widths 360 + 1280, themes light + dark. Pick the routes that render the changed component
(e.g. `/`, `/fixtures`, `/series/2MQ`, `/matches/14VQ`, `/players/1IG`). Tabs that live in the URL can be
passed as routes (`/matches/14VQ?tab=scorecard`).

- `FAIL` (sideways scroll, overflow outside a scroller, console error) — fix before handing off.
- `warn: text < 11px` / `tap targets < 32px` — fix if it's on the changed component and is readable
  text or a real control; badges, form bars and inline links in prose are known exceptions.
- `warn: page shows a data error` — the check proves nothing; fix the data source first.

## 3. Screenshots (look only at what changed)

```bash
cd frontend && npm run ui:check -- /route --el '[class*="Component_class"]' --out <scratchpad>/shots
```

- `--el` crops to one element (CSS Modules classes match with `[class*="File_class"]`) — far fewer
  tokens than a full page. `--full` captures the whole page (capped at 2400px); default is the first
  screen. `--widths 390` / `--themes dark` narrow the run.
- Open the PNGs and review against `.claude/skills/design-standards.md` › Before handing off:
  belongs to the site, both themes, no clipping, tokens only, nothing extra.

## 4. Report

One line per route/width/theme that failed or changed, and what was fixed. Don't paste the full log.
