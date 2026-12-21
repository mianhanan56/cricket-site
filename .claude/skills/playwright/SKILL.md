---
name: playwright
description: Test PulseCrease functionality with the Playwright plugin and report bugs. Use only when the user asks for it (/playwright, "test X with Playwright", "find bugs in X"). Design review is the ui-check skill, not this.
argument-hint: "<page or flow, e.g. fixtures filters | alerts flow | /matches/14VQ> [prod]"
---

# /playwright

Only on request. Scope: $ARGUMENTS — one page or flow. If empty or "everything", ask which page or
flow first. `prod` in the arguments means test `https://pulsecrease.vercel.app` instead of a local site.
Design (spacing, colour, type, overflow) belongs to the `ui-check` skill; report a visual problem here
only when it breaks a function (a control hidden, unreachable or overlapped).

## Setup

- Site: the user's dev server on :3005 if it answers; otherwise a scratch copy (HANDOFF › Gotchas),
  never a second `next dev` in `frontend/`. If `*.workers.dev` is blocked, point the copy at
  `https://pulsecrease.vercel.app/api/worker`.
- Test production only when the arguments or the user say `prod`.

## How to test (token-lean)

- Navigate with the Playwright tools and read pages with the **accessibility snapshot**, not
  screenshots. Take a screenshot only to show a bug.
- Phone (390×844) and desktop (1280×800). Light theme unless the bug is theme-specific.
- For each flow: do what a reader does — tabs, filters (inline and the phone Filters sheet), search
  (overlay and `/search`, `/` shortcut), Back/forward, follow/unfollow, alerts create/edit/delete,
  notification centre, theme toggle, keyboard (Tab, Enter, Esc, arrow keys in menus), and URL state
  (`?tab=`, `?format=` … survive reload and a shared link).
- After each step check: console errors, failed requests (4xx/5xx), the URL, focus position, and
  that the page did not jump to the top.
- Live data changes under you: a match can change state mid-test. Note the match id and time.

## Report

Most severe first, one block per bug:

- **Where**: route, viewport, theme
- **Steps**: numbered, from a fresh load
- **Expected / actual**
- **Evidence**: console/network line, or a screenshot path
- **Likely cause**: file:line if found without a long search

End with what was tested and passed, in one line. Don't fix anything unless asked; tidy up
any scratch server you started.
