# Project Status — PulseCrease

Last updated: 2026-12-21. Current feature set and health only — history is in `git log`
(and the long-form version of this file: `git show 76f052c:PROJECT_STATUS.md`).

## Features

- **Home**: live stage (`LiveHero` / `NextUpHero`, the on-pitch signature), score ticker, Live /
  Upcoming / Results / All tabs, competition filter, upcoming rail with infinite scroll, results,
  My Cricket band, match quiz card. First list server-rendered.
- **Match centre**: score header, live panel (crease, pulse, ball timeline), scorecard (captain /
  wicket-keeper labels, ball-by-ball popups, average and strike rate of players yet to bat), commentary (reader-timezone stamps, notes and stat cards
  in the feed), key moments, momentum worm, win probability (DLS targets), head-to-head, Info tab
  (Playing XI + bench, broadcasters / "Watch live" links), Stats tab, AI quiz (Gemini free tier).
  Tab in `?tab=`.
- **Fixtures**: week strip + calendar, Gender / Format / Competition filters.
- **Series**: list (status / competition), detail with match cards, points table, leaders, squads,
  stat pages (The Hundred at 5-ball sets).
- **Players / teams / venues**: profiles; player Form (Recent / By series, live figures every 30s),
  Career (International / Domestic); directories; rankings (Gender · Format · Ranking); batter v
  bowler matchups (`/players/compare`, derived from ball-by-ball feeds), and two batters or two bowlers
  side by side (international careers by format, the better figure in bold, last innings), two teams
  (record, meetings, leaders) or a player against a team (their record and each match); each side picks
  Batter, Bowler or Team. Teams and player v team need the Worker's `/records/rivalry`.
- **Records**: international leaders (`/records/[format]/[type]/[period]`, one team's players
  at `…/all-time/[team]`): runs, wickets, 100s, 50s, 6s, 4s by format, top 100 with "Load more";
  all-time, or a calendar year from the Worker's records builder (years being built and checked,
  TODO); each year also has highest scores and best bowling. T20 (T20Is with every official T20 competition)
  shows each year once the Worker has built it; all-time T20 once every season is in.
- **Share button**: match, player, team, series and records pages.
- **Search**: overlay + `/search`; teams, ~14k players, ~1.3k series, abbreviations, record lists.
- **Follows, alerts, notifications**: multi-moment alerts, "Live match" scope, notification centre;
  delivery while a tab is open, plus opt-in push with the site closed (match start, wickets, results of
  followed teams and series; built 2026-12-28, not deployed).
- **Platform**: light/dark theme, PWA, SEO (canonicals, OG/Twitter, JSON-LD, sitemap ≈1.85k URLs),
  security headers + CSP, static/ISR rendering, WebSocket live hub (Durable Object) with long-poll fallback on the same `/live` (built 2026-12-24, not deployed).
  Anti-scraping: Worker locked to the site by `WORKER_PROXY_SECRET`, AI/scraper
  crawlers disallowed in `robots.txt`, `/terms` (no automated collection).

## Health

- Tests: frontend 364 pass, worker 259 pass (2026-12-31). tsc and lint clean.
- Build: production `next build` passes from an isolated copy on Next 15.5.31.
- Deploy: frontend on Vercel (team paused 2026-11-21, lifts 2026-12-21); Worker on Cloudflare,
  deployed 2026-12-22 (records builder included); `WORKER_PROXY_SECRET` set 2026-12-23.

## Known open issues

See TODO.md. Notable: unknown detail URLs answer 200 + noindex (needs the user's call); on-pitch
`--text-3` on surface-3 over the stripes is ~4.2:1 contrast; run-out detection in per-over figures
reads commentary text.
