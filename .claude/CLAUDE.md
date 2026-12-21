# Cricket Site — Claude Code Instructions

## Design Standards
Before ANY UI/design task, read and follow:
.claude/skills/design-standards.md

## Project Docs (read the minimum)
- Read `HANDOFF.md` first — state, gotchas, user rules.
- `ARCHITECTURE.md`: only the sections the task touches (`grep -n '^## ' ARCHITECTURE.md`).
- `TODO.md` when picking work; `PROJECT_STATUS.md` for feature/deploy/test state.
- Keep them short: edit in place, no dated changelog entries — git log is the history.

## Project Structure
- Frontend: Next.js 15 App Router + SCSS Modules
- Two packages, no root package.json: `frontend/` (site) and `worker/` (Cloudflare Worker data proxy)

## Key Rules
- NEVER push to git — user does that manually
- SCSS only — no Tailwind, no inline styles
- No inline styles anywhere
- Mobile first always
- Read design-standards.md before every UI change
- After every UI change run the ui-check skill (`npm run lint:css` + `npm run ui:check`) before handing off
- Functional testing / bug hunts use the `/playwright` skill (Playwright plugin) — only when the user asks
- **Few comments.** No paragraph-long prose blocks above components or styles, no
  narrating what the code already says. Comment only a non-obvious *why* — a
  workaround, a data quirk, a rule that isn't visible from the code — and keep it
  to a line or two.

## Banned Patterns (never add — remove on sight)
- **No accent bar on headings.** Never put a small vertical stripe beside a
  section title (`border-left: 3px solid $accent`, or a `::before` bar). A
  heading is typography — size and weight carry it. Same for any thin decorative
  rule that only exists to mark a block.
- **No tiny hint links.** No 10–12px muted micro-link tucked in a corner —
  "Full schedule", "View all", "See more", "More →". If the destination matters,
  it is a real, readable link or button in the flow of the layout; if it doesn't,
  it doesn't ship. Section headings at normal heading size are fine — the rule is
  about the small greyed-out text, not about the words.