# Handoff — PulseCrease

Last updated: 2026-12-21. **Start here.** Read this file in full, then only what your task needs:
`grep -n '^## ' ARCHITECTURE.md` and read the sections you touch; TODO.md when picking work;
PROJECT_STATUS.md only for feature/deploy/test state. Full history: `git log`, and the long-form
versions of these docs in git (`git show 76f052c:HANDOFF.md`, same for the other three).
If anything conflicts, trust: source code → ARCHITECTURE.md → PROJECT_STATUS.md → HANDOFF.md → TODO.md.

## Project

Live cricket site (scores, match telemetry, momentum, series stats, alerts, match quiz).
Next.js 15 App Router (React 19) + TypeScript + SCSS Modules in `frontend/`, deployed to Vercel
(`pulsecrease.vercel.app`). All data comes from the upstream's undocumented internal APIs through a
Cloudflare Worker in `worker/` (`pulsecrease-api`). **No backend, no database** (the Worker's
Durable Objects store year records and push sign-ups). Docs and comments call
the data source "the upstream" — never name it (user rule); only `worker/src` hosts/headers and
`worker/scripts/probe.sh` do, because the calls need them.

## Current state

- Code is committed (HEAD `76f052c`); the 2026-12-21 doc trim is uncommitted. The user commits, pushes and deploys.
- Vercel paused the team on 2026-11-21 for the Hobby plan's 4h/month Fluid Active CPU; the pause lifts
  2026-12-21. Pages are now static/ISR (ARCHITECTURE › Caching / freshness › Rendering mode). After the
  deploy, watch Vercel Usage → Fluid Active CPU for a few days.
- Owed user actions (TODO.md, High): check the Worker lock from outside, dashboard rate limits,
  custom domain + Search Console.
- Records (2026-12-22): all-time lists live. Phase 2: the Worker's records builder is deployed and
  filling every year from 1950 (~1.5 days; `/api/worker/records/status`). The site's year pages are
  built but not pushed: check the years first (TODO.md), then ship. Team lists (2026-12-28) are built,
  not deployed, and so are the years' highest scores and best bowling: deploy the Worker first, their
  pages error without `/records/team` and `/records/year` types 7 and 8.
- Share button and yet-to-bat averages (2026-12-28) are built, not deployed: Worker first (`SHAPE_VERSION` 5);
  until then the averages just don't show.
- Push alerts (2026-12-28) are built, not deployed: set `VAPID_KEY` once, deploy the Worker (migration `v3`), then the
  site (worker/README › Push alerts). The switch stays hidden until the Worker has the key.
- Push covers your own alerts too (2026-12-30): sign-ups now send `wants` by key (ARCHITECTURE › Automations), with team
  and batter 50/100 added. Built, not deployed; the old sign-up format is gone, so the Worker and site go out together.
- Security pass (2026-12-29) is built, not deployed: `npm install` in `frontend/` first (Next 15.5.31 and patched
  packages), then Worker before site as always.
- Match list decoded in the Worker (2026-12-29, step 1 of moving match logic to the server) is live, Worker and site.
  Alert and live-list fixes after it (2026-12-29) are site only, pushed.
- Match cards, balls, win probability, graph, key moments and alert moments worked out in the Worker (2026-12-30, the rest of
  that move) are built, not deployed: Worker first, since the site needs its `/match/card|view|story|events` routes and new
  live topics (ARCHITECTURE › Match detail).
- Small fixes (2026-12-29) are pushed: the hourly live hub check needs a Worker deploy, the rest is the site.
- Alert sign-up limits kept through restarts (2026-12-29) are in the same Worker deploy. Push the site first: its privacy
  page says what is stored.
- Redesign: home and match centre have had their layout pass; next pages are the user's pick
  (series, fixtures, rankings, teams, players).

## Setup and commands

```bash
cd frontend && npm install && npm run dev       # :3005 (3000 is another app), deployed Worker by default
cd worker && npm install && npm run dev         # :8788 local Worker (optional)
cd frontend && npm run local                    # frontend against the local Worker (.env.wrangler.local)
cd frontend && npm test && npx tsc --noEmit -p . && npm run lint
cd frontend && npm run lint:css               # design-system rules (stylelint)
cd frontend && npm run ui:check -- /fixtures    # layout checks + screenshots, see .claude/skills/ui-check
cd worker && npm test && npm run typecheck
cd frontend && npm run check:live               # audits today's live feed (network)
```

- No root package.json; the README's `--workspace` commands don't work from root.
- Env vars are optional (`NEXT_PUBLIC_WORKER_URL`, `NEXT_PUBLIC_SITE_URL`, `GEMINI_API_KEY`,
  `WORKER_PROXY_SECRET`). Never put a localhost Worker URL in `.env.local` — production builds throw on it.
- The deployed Worker has `WORKER_PROXY_SECRET` (since 2026-12-23), so it is locked to the site: local `npm run dev`
  (and `npm run check:live`) against it needs the same value in `frontend/.env` or `.env.local`. Rollout: Vercel secret + site redeploy
  first, then the Worker (`worker/README.md`).

## Gotchas

- **Never run `next build` or a second `next dev` inside `frontend/`** — they share `.next` with the
  user's dev server and corrupt it. Verify builds from a scratch copy: rsync `frontend/` (minus `.next`,
  `node_modules`), symlink `node_modules`, build/start on another port; headless checks need CORS off. Scratch dirs in `/tmp`
  don't survive a reboot.
- Worker CORS allows only `https://pulsecrease.vercel.app` (plus `http://localhost:*` under `wrangler dev`);
  a new site origin needs adding in `worker/src`.
- This network sometimes blocks `*.workers.dev`; then set
  `NEXT_PUBLIC_WORKER_URL=https://pulsecrease.vercel.app/api/worker` in the scratch copy. Browser reads
  already go through `/api/worker/*` (Next rewrite); the live socket dials the Worker directly.
- The upstream wire format is single-letter keys and changes without notice. The Worker renames them to
  camelCase in `worker/src/shapes/` — a new upstream field needs a line there first. Probe the upstream
  with `worker/scripts/probe.sh`. "Invalid Host header" = wrong upstream host.
- Deploy the Worker before the site whenever a shape changes (`SHAPE_VERSION`).
- New pages must stay static/ISR: no server `searchParams`, `generateStaticParams() { return [] }` on
  dynamic segments, filters read after mount (`lib/urlFilters.ts`, `useQueryTabs`). Only `/series/[id]`
  and `/api/quiz` are dynamic; `/rankings` lists are static pages reached by query rewrites (ARCHITECTURE › SEO).
- The match list is decoded in `worker/src/matches`, which imports pure rules from `frontend/lib` (`worker/src/shared.ts`):
  after changing one of those files run the Worker's tests too, and deploy both.
- `lib/api` is split by domain: decoders in the domain module, shared lookups in `names.ts`, export from
  `index.ts` only what callers outside need. Wrap a loader that `generateMetadata` shares in React `cache()`.
- Polls that change nothing keep the previous objects; for a per-poll tick read `lastUpdated` from
  `useApiMatches`.
- Derived data (H2H, venues, team form) comes from the shared window in `getApiFixtureRange`; keep
  callers on the same window so they share cache entries.
- "Live" anywhere a reader sees it means `isLiveNow` (`lib/matchState.ts`), never `status === 'LIVE'`.
  Stumps matches are in Home's All tab only. This rule is final (user, 2026-10-07).
- Never guess result attribution or Player of the Match; unattributable results are counted separately.
- Checks belong on the server: the browser asks, the Worker or route decides and answers with what it did.
- Security: a new Worker route's string params need an `enum`/`pattern`; a new third-party origin needs
  a CSP entry in `next.config.js`; `/_next/image` is off. Worker error bodies carry only the upstream
  status — use `npm run tail` for the upstream's text.

## User rules

- Never commit or push; never add Co-Authored-By/Claude trailers.
- Don't touch production services (Vercel, Cloudflare, Google Cloud) without explicit instruction.
- Read `.claude/skills/design-standards.md` before any UI change.
- SCSS Modules only; no Tailwind; no inline styles (except `next/og` images); mobile first.
- Few comments: only a non-obvious *why*, one or two lines.
- Banned: accent bars beside headings; tiny muted "View all"/"More →" links; explanatory or
  data-provenance captions beside labels; page subtitles describing the page; 3D effects; the green
  on-pitch match header (`ScoreHeader` stays as is).
- No restreams/iframes of unlicensed live video (declined 2026-10-21); news was removed from the site
  (2026-11-19) — don't bring it back unasked.
- Keep HANDOFF / PROJECT_STATUS / ARCHITECTURE / TODO; never delete them.
- Delete test files you create for a task (the 2026-11-11 security tests stay).
- Update these docs in the same task as the change, in place — replace stale lines, don't append
  dated history. Move finished TODO rows out (one line in PROJECT_STATUS if it's a feature).
