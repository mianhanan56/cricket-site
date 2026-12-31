# Architecture — PulseCrease

Live cricket site: scores, match telemetry, momentum, series stats and client-side alerts.
Last verified against source: 2026-10-26; Security section 2026-11-11.
Reference, not a read-through: list sections with `grep -n '^## ' ARCHITECTURE.md` and read only the ones
your task touches. Edit sections in place when the code changes.

## System overview

```
Browser ──(client polling via /api/worker/*)──┐   (live WebSocket goes straight to the Worker)
                                              ▼
Next.js 15 (Vercel) ──SSR/ISR fetch──▶ Cloudflare Worker `worker` ──▶ upstream internal APIs
                                        (allowlist + edge cache + CORS)     (5 upstream hosts)
```

- **There is no backend and no database.** The old Express + Prisma + Postgres (Neon) backend
  was retired and its directory deleted.
- Every piece of data comes from the upstream's undocumented internal APIs, reached only through
  the Worker. The frontend never calls the upstream directly.
- **Browser reads go through the site's own origin** (2026-11-04): `apiGet` in the browser calls
  `/api/worker/<route>`, which `next.config.js` rewrites to the Worker (Vercel proxies it). Some
  networks block `*.workers.dev` (seen from the user's own connection: TCP to the Worker's IPs
  hangs), which left Home's live board empty (Home's first match list has been server-rendered since
  2026-11-10; the poll still runs in the browser). Server renders
  still call the Worker directly. The `/live` WebSocket can't be proxied by Vercel, so it still
  dials the Worker; where that's blocked the browser long-polls the same `/live` through the proxy.
- User state (follows, alert rules, notifications, theme) lives in the browser (`localStorage`). The one
  exception is opt-in: push alerts keep a browser's push address and follows in the Worker (Automations › Push).

## Folder structure

```
cricket/
├── .claude/                 CLAUDE.md (project rules) + skills/design-standards.md
├── README.md                Canonical overview; data-source table per page
├── frontend/                Next.js 15 App Router app (React 19) — the whole application
│   ├── app/                 Routes (see "Pages" below); page.tsx + <name>.module.scss per route
│   ├── components/          Grouped by domain: automations, brand, fixtures, follow, home,
│   │                        insights, layout, live, match, notifications, player, rankings,
│   │                        search, series, ui
│   ├── hooks/               useApiMatches (shared live poll), useQueryTabs (URL-synced tabs via history.replaceState — no server round-trip, so no scroll jump; static pages pass a `read` so the URL is applied after mount)
│   ├── lib/                 Data client + pure domain logic (see "Modules")
│   ├── data/                rankings.json — bundled fallback snapshot only
│   ├── scss/                component.scss (tokens/mixins), global.scss (custom props, resets), main.scss
│   ├── tests/               node:test unit suites (run via tsx)
│   ├── scripts/check-live.mts  Network audit of today's live feed (not part of npm test)
│   ├── types/index.ts       All shared interfaces
│   └── next.config.js       PWA (next-pwa), security headers + CSP, staleTimes, prod URL guard
└── worker/                  Cloudflare Worker fronting the upstream
    ├── src/index.ts         Request handling, CORS, cache, SWR
    ├── src/routes.ts        Route allowlist: upstream, method translation, typed params, TTLs
    ├── src/hubRules.ts      Live hub limits: topic admission, socket and message ceilings
    ├── src/matches/         The match list decoded: status, scores, notes, results, names
    ├── src/match/           One match: card decoding, the view and its figures, alert moments
    ├── src/shared.ts        The pure rules imported from `frontend/lib` rather than copied
    ├── src/push/            Push alerts: sign-up rules, change detection, encryption, the hub that sends
    ├── tests/               node:test suites for params, hub rules and the handler (`npm test`)
    ├── src/upstreams.ts     The five upstream hosts
    ├── scripts/probe.sh     Manual endpoint probing
    └── wrangler.toml        Name `pulsecrease-api`, dev port 8788, ALLOWED_ORIGINS
```

There is **no root `package.json`**, despite the README describing npm workspaces — run
commands inside `frontend/` or `worker/`.

## Worker (`worker`)

- Every route is a plain **GET** with query params; the Worker translates to the upstream's
  POST/JSON where needed so responses stay cacheable.
- Params are typed and bounded; unknown params are dropped (keeps cache keys stable), bad values
  return 400. Every string param has an `enum` or a `pattern` (a type error otherwise): keys are
  `[A-Za-z0-9]{1,12}`, the commentary cursor digits, `/mapping` drops list items that aren't keys.
- Sends the upstream site as `Origin`/`Referer` (their hosts 400 with "Invalid Host header" otherwise).
  Policy: no bot-protection circumvention — if the upstream adds a challenge, stop.
- No KV. The allowlist is what keeps it from being an open relay. One secret, `WORKER_PROXY_SECRET`
  (2026-11-21): set in the Worker (`wrangler secret put`) and in Vercel (server-only, no `NEXT_PUBLIC_`).
  With it set the Worker is locked to the site (2026-12-22): data routes 403 without the secret
  header, `/health` and preflights stay open, and `/live` also refuses a dial with no `Origin`.
  Rollout order and local dev: `worker/README.md` › Rate limits and the site lock.
- Callers are told little (2026-11-11): `/health` is `{status:'ok'}`, an unknown path `{error:'Not found'}`,
  a failed upstream call `{error, status}` — the upstream's URL and error text go to the log only. A 200 that
  isn't JSON is a failure too, never cached; answers always go out as JSON with `nosniff`. An
  upstream 400/404 is held 60s in the edge cache (not 401/403/408/429/5xx, which are outages, and never
  over a body being served stale). `RATE_LIMITER` (3000/min per reader) runs before every
  route; `COLD_LIMITER` (1000) and `HEAVY_LIMITER` (120: the story, the built records) count only what the edge cache lacks. Browsers and server renders both reach the Worker from Vercel's addresses, so `CF-Connecting-IP`
  is only the key when the `x-pulse-proxy-secret` header is missing or wrong; with it,
  `frontend/middleware.ts` (on `/api/worker/*`, which strips client-sent `x-pulse-*`) forwards the
  reader's IP as `x-pulse-client-ip`. A server-side `apiGet` (secret, no IP) is not limited: one shared
  server bucket could be drained by a visitor requesting random uncached pages. `experimental.caseSensitiveRoutes`
  keeps `/API/Worker/…` from reaching the rewrite without the middleware.
  `ALLOWED_ORIGINS` is production only; a Worker on localhost accepts localhost origins by itself.
- `/mapping` (`src/names.ts`): the isolate keeps every name it has served and asks the upstream
  only for unseen keys (unknown ones are remembered 5 min); the rest goes through the edge
  cache as usual. `X-Worker-Cache: MEMORY` when nothing went upstream. Needed because the edge
  cache keys the whole key set — one new key missed it for all (~1s upstream each).
- Upstream hosts: `oc` (oc.crickapi.com), `stats`, `content` (commentary),
  `php` (api.goscorer.com — live match list). Wrong host ⇒ "Invalid Host header".
- Routes (TTL): `/matches/list` 2s (decoded, below) · `/matches/live` 2s (as sent; for pages opened before `/matches/list`) · `/rankings` 1h · `/rankings/players` 1h · `/mapping` 6h ·
  `/fixtures` 5m · `/match/info` 5m · `/match/card` · `/match/view` · `/match/story` 5s · `/match/events` 10s (decoded, below) · `/match/scorecard` 5s · `/match/commentary` 5s ·
  `/player/overview` 1m · `/player/matches` 1m · `/series/matches` 5m · `/series/table` 5m · `/series/squads` 1h ·
  `/series/overview` 30s · `/team/matches` 5m · `/records/top` 1h (GraphQL on `crickapi.com`; a 200
  carrying `errors`, or no `getFinalData`, is a 502 via the route's `failed` check, never cached) ·
  `/records/year` 1d (this year 10m) · `/records/years` 10m — those two from the records builder, not the
  upstream. Full detail and wire formats: `worker/README.md`
  and `worker/src/routes.ts`.
- **Response shapes** (`src/shape.ts`, `src/shapes/*.ts`, 2026-10-28): the upstream's single-letter
  keys are renamed to camelCase (`c1` → `headline`, `t1f` → `team1Key`) and unread fields dropped,
  before a body is cached (`store`) or pushed by the hub (`refresh`). Values are untouched — apart from the
  match list and match detail, packed strings and codes are still decoded in `frontend/lib/api`, whose `Api*` interfaces mirror the shapes.
  `/mapping` is shaped after its merge with the isolate's names. The edge cache key carries
  `shape=<SHAPE_VERSION>`; bump it whenever a shape changes. Worker and frontend must ship together
  (Worker first). Team/series/venue/player keys still resolve through `/mapping`
  (`{ teams, venues, series, players, umpires }`, entries `{ key, name, shortName, … }`).
- **Match list** (`src/matches/`, 2026-12-29): `GET /matches/list` and the hub's `list` topic carry finished `Match`
  objects by id; the site decodes nothing of the list. Push alerts read matches by the same functions. Rules the pages
  also need (`notes`, `attribution`, `codes`, `refs`, `overs`, `venue`) stay in `frontend/lib` and are imported through
  `src/shared.ts`, so the Worker is built from the whole repo and those files must stay free of React and `apiGet`.
  `BreakWatch` drops a break the scores move under. The hub's is the one that counts: kept in its storage (the runtime
  drops an idle hub's memory), forgotten after 3 minutes without a look. The route asks the hub only when a break shows,
  and again after 20s or once that match's label or score changes; if it can't answer in 3s the isolate's own watch does,
  and the hub is left alone for 10s. A label played through is believed again after an hour with no score.
  A list with no matches, or mostly unreadable, is a failure, so readers keep the last one. While names can't be
  read, a match with an unnamed side waits, but a list short of more than a tenth is a failure too. A start time the upstream gives as a
  countdown reads as now, in 10-minute steps, or that match would change on every read.
- **Match detail** (`src/match/`, 2026-12-30): `/match/card` is a match's innings, `/match/view` those plus its newest
  balls and the figures read off both together (equation, win probability, situation, stand), `/match/story` the graph
  and key moments from whole innings, re-read by the page when the view's `stamp` moves (an over, a wicket, an innings).
  `view.ts` keeps what it last saw of up to 40 matches: an older copy of a card is ignored three times, then taken as a
  scorer's correction, and a revised target is remembered once found. A card whose names can't be read is a failure, not a
  card of keys. `events.ts` compares looks at the list and the feed and announces alert moments under stable keys, so a
  restarted hub or a second tab repeats none; what it has seen is in the hub's storage (`events`, dated again each minute). Whole-innings history
  (Commentary tab, ball popups, matchups) is still decoded in the browser, by the same `lib/api/feedRows.ts`.
- **Live hub** (`src/live.ts`, Durable Object `LiveHub`, one instance): `/live` upgrades to a
  WebSocket. Topics `list` (snapshot, then per-match diffs), `matches` (the same as sent, for older pages; one
  upstream read serves both), `match:<key>` (the view, less finished innings long unchanged), `events` and `balls:<key>` (alert
  moments from the list / from one match's balls); `card:<key>` and `feed:<key>` as sent, for older pages. Topics due together share a read. One upstream poll per topic for all sockets:
  2s while changing, 10s/30s when quiet (the list and the alerts read off it stay on 2s while a match
  is in play: live, not on a break, its score moved in the last 10 minutes, `src/matches/play.ts`; a match that moves on one topic puts its card and feed back to 2s,
  `hurry`), stops with no subscribers. Frames carry `epoch` + a
  global rising `seq`; diffs carry `prev`. Origin checked against `ALLOWED_ORIGINS`. Upstream
  fetch shared with the HTTP path via `src/upstream.ts`. Limits (`src/hubRules.ts`): a match's
  topic is admitted only for a match in the current list (otherwise ignored; the page's HTTP poll
  carries on), 30 topics a socket, 400 in the hub, 100 sockets an address, 10,000 in all, and a
  message over 4 KB or more than 40 in 10s closes the socket. The alarm sets the next one once, as it ends
  (each is billed as a row written), or after 3s if a read holds it up; it makes at most 40 upstream reads per alarm (most overdue first, 4 topics at a time), and each read has a 12s
  whole-body ceiling that aborts it (`readUpstreamJson`), so one stalled body can't freeze the hub. After 2 failures in a row a topic sends
  `topic:stale`; `lib/live/socket.ts` treats it as not ready, so hooks fall back to their fast polls.
- **Long poll** (same `/live`, plain GET, needs the site secret): `?epoch=…&topics=matches@812,card:<key>`
  names the seq held per topic. The hub answers `{frames}` (the socket's frames) at once if anything is
  newer, else holds the request until a topic moves (300ms to batch) or 25s pass. The `matches` diff spans
  every update since the seq held; an unknown epoch or an older seq gets the snapshot. A polled topic keeps
  refreshing 30s past its last hold; 300 polls an address, 5,000 in all. Held polls keep the object awake.
- Every upstream run on the HTTP path races `RUN_DEADLINE_MS` (fetch timeout + 2s), so an `inFlight`
  key is always released even when a body read stalls past the fetch's own timeout (seen 2026-10-21:
  live scorecard/commentary keys hung for good). Logged as `upstream unsettled`.
- Logging (Workers observability): one `console.warn` per failed upstream call on the HTTP path
  (route + status/detail); the hub logs a topic once when it starts failing and once on recovery.

## Frontend modules (`frontend/lib`)

| Module | Responsibility |
| --- | --- |
| `api/` | The data client (split by domain 2026-10-23; import everything from `@/lib/api`, whose `index.ts` re-exports the public API). Layers, no runtime import cycles: `client` (`apiGet`, `WORKER_URL`, `FetchOpts`, `isRejectedRequest`, `inWidth` — at most N calls in flight) → `names` (the only door into the name cache: `resolveKeys`; `toTeam`, `seriesRef`, `venueOf`, crest/portrait URLs) → `codes` (schedule-row status/format/Hundred codes) → domains: `matches` and `matchView` (the list and match detail, decoded by the Worker), `notes` (is a reported break still current), `refs` (team/series/venue from a key), `scorecard`, `matchInfo`, `commentary` + `feedNotes`, `schedule` (series rows, archived and `fx-` matches), `series`, `fixtures`, `player`, `playerMatches`, `standings`, `leaders`, `statTables`, `squads`, `attribution`, `teams`, `rankings`. |
| `headToHead.ts`, `venues.ts`, `venue.ts` | Records **derived** from the schedule corpus (`getApiFixtureRange`) — the upstream has no H2H/venue/team-results endpoint. |
| `matchState.ts`, `liveScore.ts`, `innings.ts`, `situation.ts`, `crease.ts`, `overs.ts`, `balls.ts` | Match state machine, innings reading, one-line situation text, crease context, ball parsing. |
| `momentum.ts`, `pulse.ts`, `telemetry.ts` | Worm graph points, live pulse readings, chase telemetry. The Worker runs these, `winProbability` and `keyMoments`; `matchView.ts` is what it sends. |
| `automations.ts`, `notifications.ts`, `follows.ts`, `persisted.ts` | Browser-stored rules, alert ledger/keys, follows (and `followedMatches`, the order both My Cricket views use), localStorage wrapper. |
| `playerSeries.ts` | Player series record: format vocabulary, merging the batting/bowling page lists (only series both lists have reached are shown), default series, batting/bowling summaries. Pure; pages come in through a fetcher. |
| `rankings.ts`, `directory.ts`, `playersDirectory.ts` | Rankings with bundled fallback; team/player directories built from ICC ranking lists. Team lists come from rankingFront (top 10 per format) except men's Test, read in full from `/rankings/players?category=team&play=team` so all 12 Test nations are in the directory. |
| `search.ts`, `searchIndex.ts` | Client-side search over matches + `/api/search-index` (ranked players/teams, plus every series in `/fixtures?wise=2` pages −60…6 (the Worker floor, ≈ March 2022) via `getApiSeriesCatalogue`, nearest pages first, so series outside the live feed are findable) + `/api/search-players` (every player in a squad for series in `/fixtures?wise=2` pages −20…6, ≈14k, as `[id, name, team, squads]` tuples; prerendered, ISR 6h, ~470 KB raw). `loadSearchIndex(cb)` calls back twice — ranked + live first, then with the squad list — and player ties rank by squad count. |
| `tabs.ts`, `queryParams.ts`, `uiState.ts`, `navigationDepth.ts` | URL tab vocabularies/validation, overlay state, back-button depth. |
| `matchType.ts`, `featured.ts`, `fixtureDays.ts`, `datetime.ts`, `relativeTime.ts` | Classification, featured match choice, calendar keys, time formatting. |
| `timeout.ts` | `withTimeout(ms, signal?)` — every client fetch's deadline (Worker 15s, search index 15s); links signals by hand where `AbortSignal.any` is missing. |
| `text.ts`, `site.ts`, `seriesFormat.ts` | `ordinal`/`plural`; `SITE_URL` (env → Vercel production domain → localhost); `MATCH_FORMAT_LABEL` + series format phrases. |

Shared vocabulary lives in one place each: `isChaseTight` (telemetry), `MATCH_FORMAT_LABEL`
(seriesFormat), `RANKING_FORMAT_LABEL`/`FORMAT_ORDER` (playersDirectory), `TeamCrest` (types).
Stored alerts are rebuilt field by field in `parseAutomations`; an unreadable scope drops the alert.

Match-list innings (`feedInnings`): the upstream's `j/k/l/m` are the innings in batting order. The slots
assume the sides alternate; `followedOn` swaps the last two for a follow-on — from `d`, which runs
3 then 6 in a normal match and 4 then 5 after a follow-on; finished also from the result (won by wickets →
batted last; lost by runs → batted last; won by an innings → batted once). All in `worker/src/matches/decode.ts`,
which push alerts use too. A 0/0 in 0 overs that `d` doesn't
name as in play is an innings nobody has batted and is dropped: the upstream sends one mid-innings after
closing an innings by mistake. The card has the same phantom; `settleCard` (`innings.ts`, applied in
`useApiMatchExtras`) marks it not started, and `feedFromRows` drops the withdrawn `tc` row (`sh` 0);
`withoutMistakenClose` (`telemetry.ts`) drops the innings end and target an open page already holds.
The card's stands can freeze at the same moment; `caughtUpStands` (`scorecard.ts`) rebuilds those
behind the fall of wickets and adds any no longer listed. `npm run check:live` audits today's matches for all of these. Pinned in `tests/scorecard.test.ts` › follow-ons. The home scoreboard
still prefers the fetched card (`withCard` in `LiveHero`) and shows a Test's `matchSituation`.

Formats: `MatchFormat` is `TEST | ODI | T20 | T10`. T10 comes from `fo`, the `n % 4 == 3` slot
(unless `hb` marks The Hundred, which stays T20) or `ft` 4 on schedule rows.

Home reads two extra sources besides the feed, so its figures match the pages they summarise:
`hooks/useFixturesAhead` (`/fixtures`, one page per call via `getApiFixturesPage`) adds fixtures
the feed window omits to Upcoming/All, up to the last row read. It reads nothing while a match is
live on the Live tab — only for the Upcoming/All tabs or the next-up stage — starts with page 0,
and the Upcoming tab reads the next page as its end scrolls near (infinite scroll). Pages are
cached module-level for 5 min so remounts and React's dev double-effect share one request; `hooks/useSeriesTotals` swaps "Series in
progress" onto each series' own schedule (`withSeriesSchedules`) and renders nothing until it
answers. Home's tabs (user rule, 2026-10-07): Live = play on or resuming today (`isLiveNow`);
a multi-day match at stumps is in **All only** until the next day's play starts, then Live again;
finished → Results. So All = Live + Upcoming + Results + matches at stumps. The ticker, stage and
Insights show live-now matches only. Insights is out of the header, dock, footer and sitemap
(2026-10-22, user ask); `/insights` still renders for anyone who has the link.

Home layout (redesign, 2026-10-21; the 3D wave ribbon was removed at the user's ask): a match
switcher strip (`ScoreTicker`, page colours, picked match = solid green pill) above the stage
(`LiveHero`: on-pitch scoreboard — batting side big on the left, other side right, chase sentence,
figure tiles, batter/batter/bowler cards, this over, match centre button; `NextUpHero` when nothing
is live). `LiveHero` is keyed by match, so `ScoreTicker` scrolls the picked pill back into view on
mount. Then Your cricket band (only when following), the Matches board — Live and All are a flat
`MatchGrid` of `MatchTile`s (All opens at 12 with a "Show all" button), Upcoming is `UpcomingRail`,
Results is `ResultList` cards (no Player of the match: the match page has it, user ask) — then
`FollowPrompt` (only when following nothing), and Series in progress when nothing is live.
Scoreboard pitch (`components/live/PitchView`, 2026-10-22, user ask): a side-on SVG pitch in the
face-off's middle column on desktop (replacing "vs"), a strip under the sides below that. It plays
the newest delivery when one arrives while it's on screen (keyed by innings/over/ball/extra, never
the ball present at mount), with a badge for every ball (Dot ball, `runsLabel` for runs and extras,
Four/Six/Wicket): runs and byes roll into the field; a four streaks back along the ground, a six
flies out, a wicket breaks the striker's stumps. The hero score is sized to its column (`cqi`) and
runs/wickets never split across lines. Reduced
motion gets the badge only. Colours `--clay`/`--stump` live in `on-pitch`.
Commentary tab (2026-10-22, the sidebar was removed at the user's ask): one full-width feed with
The upstream's own interleaved items between the balls under "All". `feedFromRows` decodes them into
`FeedNote`s (`types/index.ts`) beside balls and overs: `t` writers' notes and `t/f` records
(markup parsed by `richText` into bold/heading runs, never rendered as HTML), `ps` new-spell and
new-batter cards (format career, rank, age; for bowlers `runs` is wickets and `sr` economy), `pbc`
batter v bowler, `pvtc` player v the opponent, `ac`/`rc` reviews (`review_type` 0 batting, 1
fielding; `result` 1 out; `ultraedge` 1 bat involved; retained/lost from the side's reviews-left
before and after), `pm`/`tm` milestones, `w` dismissal lines, `tc` chase, `to` toss, `ic2` innings
end; polls (`pl`) are dropped. Every IST time in commentary text is rewritten as PKT in the data layer (`istToPakistan`, applied in `plainText`/`richText`; the venue's local time is kept when it differs); `components/ui/ReaderClocks` then shows those PKT stamps in the reader's own zone (`pktToZone`, DST read for the note's day). Server and hydration render PKT. `CommentaryFeed` places each note after the last ball published
before it (`at` against the ball's timestamp), over cards by over number — both by
`lastIndexAtOrBelow` (`lib/balls.ts`), which tolerates out-of-order and missing times — and draws
160 rows at a time. Cards live in `components/match/FeedNotes`. History reads **one innings per request**
(`getApiInningsFeed`, the `lastDocId=1&inning=N` form the ball popups use): the innings in play
when the tab opens, each earlier one on "load older". It answers in ~2s even while the deployed
Worker hangs on the paged walk for a live key. Match-page Live pulse reads the
window in hand (6 legal balls up) instead of waiting for 18; Insights keeps the full-window rule.
`withCard` (`lib/innings.ts`) merges the fetched card into a match and keeps the feed's
declaration flag (the card has none) — used by `LiveHero` and `MatchDetail`. Test `session`
(1–3) is the first figure of the list row's `s`, live multi-day only: "Day 5 · Session 2" in
the match header, a Session tile on the home scoreboard. Player career tables are one "Career"
section (`components/player/CareerTabs`, client) with an International / Domestic switch on its
heading; both levels' Batting and Bowling tables render on the server, the switch only swaps them,
and a level with no rows is left out (no switch when only one remains). The Career row's
rates are derived: per-format balls / dismissals / runs conceded are recovered from the upstream's
average and strike rate, summed, then re-divided (wicketless bowling formats can't be, so skipped). Loader beats have no line.
Player Recent form (`components/player/RecentForm`, client, 2026-10-22): one card with a
Batting/Bowling switch (opens on the player's role), four figures computed from the last innings
(batting runs/average/SR/best; bowling wickets/average/best/3+ hauls), a bar chart oldest→latest
with each figure above its bar and the opponent below (bar heights in 20 steps via `data-step`;
batting draws a dashed average line), and the innings list behind a "Show all" button. The card's
pieces (`StatTiles`, `FormBars`, `MoreToggle`, `FormRow`, `FormCardSkeleton`) and styles live in
`components/player/FormCard` and are shared with Series performance. `FormBars` takes one column
per match (a Test's two innings stand as a pair in it), draws even when every bar is 0 (3px stubs
under their figures — the user wanted a wicketless ODI spell charted too), and
scrolls sideways instead of shrinking columns under 26px.
Switcher pills show both sides' flags (no status dot). `TeamBadge` crests have a 2px white ring
and the image scaled 1.56× — the upstream draws a national flag across the middle 64% of its canvas.
Match page Live tab: "Recent overs" is the innings' last three overs from the whole feed (newest
page + history): one line from tablet, the overs in equal columns and the balls sized to the box
by how many there are (`data-tokens` on the strip, a container-query clamp of 22–34px per count in
`BallTimeline.module.scss`), stacked one over a row on phones; `BallTimeline` labels every over (no
"···" for a partial one).
A finished match's result is `resultText(res)`: the upstream can leave the last stoppage there for a while
after the finish ("Tea Break" on a won Test), which reads as no result, and the match page keeps
its slow list poll until a real one arrives.

Server pages wrap any loader that `generateMetadata` also calls in React `cache()` (match, player,
team, venue, series, series stats): `apiGet` always passes an abort signal, and Next skips
its fetch dedupe for any fetch with one, so without it the read and decode ran twice per request.
The match page starts the corpus read before awaiting the match; an archived match reads its card
alongside `/match/info`; `getApiTeamSquad` reads roles alongside the squad list.

`/match/info` squads: `tp` is each side's XI, `tb` the squad. Once a side's XI is named, `tb`
holds only the players left out of it, so `getApiMatchInfo` returns the XI as `squads` and the
rest as `bench`; the Info tab prints the bench under each XI.

`hooks/useApiMatches.ts` is **one shared poll** of the match list: every subscriber reads the
same snapshot and it runs at the fastest interval any subscriber requests. A poll that changes
nothing keeps the previous `Match` objects (`reuseUnchanged`, `lib/live/frames.ts`), so a per-poll
clock must read `lastUpdated`, not object identity; `isRefreshing` toggles only while an error shows.

`lib/live/longPoll.ts` stands in when the socket isn't open within 3s (at once if it was already the way in),
and stops when the socket opens or the tab hides; `isTopicLive` covers both.
`lib/live/socket.ts` is **one shared WebSocket** to the hub per page (module level, outside React;
refcounted topics, heartbeat, 1→30s backoff, resync listeners after a reconnect, closes 20s after
the last topic goes). It dials straight away (the `/health` probe was removed 2026-10-28); a Worker
without the hub is written off after 5 failed handshakes and retried every 2 min. Pure frame
rules (ordering, gap detection, list diffs, feed merging) are in `lib/live/frames.ts` and tested.
The list store and `useApiMatchExtras` apply frames through the same parsers as HTTP
(`matchesOf`, `scorecardFromRaw`, `feedFromRows`), guarded by `keepNewest` / card progress.
Balls are merged by id, then `dedupeDeliveries` (`lib/balls.ts`) keeps one entry per delivery
(innings/over/ball; wides and no balls also by score after) — the upstream re-publishes a ball under a new
id. A scorecard stand is `unbroken` only while neither of its batters is out: the upstream adds the new
pair's stand a ball after the wicket.

## Pages (`frontend/app`)

`/` home · `/fixtures` · `/matches/[id]` · `/series` · `/series/[id]` (tabs incl. stats) ·
`/series/[id]/stats/[kind]` · `/teams` · `/teams/[key]` · `/venues/[key]` · `/players` ·
`/players/[id]` · `/players/compare` · `/rankings` · `/search` · `/insights` · `/automations` · `/my` ·
`/records/[format]/[type]/[period]` · `/about` · `/privacy` · `/terms` ·
`/api/search-index` · `sitemap.ts` · `robots.ts`. Data source and freshness per page: README table.

`/players/compare` (batter v bowler; `components/player/compare`, `hooks/useMatchup.ts`, rules in
`lib/matchup.ts`): two players, every ball one bowled to the other. The upstream has no matchup
endpoint (only the live `pbc` card), so it is derived in the browser: both players' `/player/matches`
lists (batting for the batter, bowling for the bowler, 4 pages at a time) → matches both played for
different sides (teammates skipped without a read) → each match's whole feed in one request
(`/match/commentary?lastDocId=1`, no `inning`) → deliveries with that striker and bowler. Balls
faced exclude wides; a dismissal is a bowler's wicket on the batter's own ball (run outs excluded).
Matches with no ball-by-ball feed, or whose feed has no player keys (older ones), are shown as a
count (user choice). Each side has its own search box, so the slot picked into is the role; Swap
exchanges them. URL `?bat=&bowl=&format=`; static page, ~10–15s for a pair the first time, cached
10 min. Reached only from the nav: Compare in the top
bar and in the phone dock's More sheet (user, 2026-12-21).

Batters / Bowlers modes (`?mode=batters|bowlers&a=&b=&format=`, rules in `lib/compare.ts`, table in
`CareerCompare`): two international careers (Test, ODI, T20I; leagues and slices like WC ODI left out)
from the profiles alone, so no feed reads. The better figure is bold; matches, innings and ducks are
never compared, and rates only when both have 10 innings / 10 wickets. No `format` opens on the
format both played most; `all` stacks the formats rather than adding them. Last innings are the
profile's recent form filtered to the format, practice matches dropped (`getApiPlayerPage`).

Each side of the board has its own role menu, Batter · Bowler · Team (user, 2026-12-30), and the pair
is the comparison: batter v bowler, two batters, two bowlers, two teams, or a player v a team. `mode`
is the pair in order (`lib/compare.ts` `rolesOf`/`modeOf`); the four older pairs keep their names
(`''`, `batters`, `bowlers`, `teams`) so shared links open, the rest are `role-role` (`batter-team`,
`bowler-batter`…) with `a`, `b` in the order shown. Changing a role keeps each side's pick unless it
turns from a player to a team or back; Swap trades players within their roles, and a player and a
side together with theirs. The title names the pair ("Batter vs Team").

Teams mode (`?mode=teams&a=&b=&format=`, `TeamCompare`, rules in `lib/rivalry.ts`): two men's sides
from the rankings directory, read from the Worker's `/records/rivalry` (the records builder's
matches, so Tests only from Dec 1949: "Tests since 1950"). Winners are read off the result sentence
with the sides' names (`attributeResult`); a sentence naming neither counts as played, not won, and a
failed name read is an error, never a 0–0. No `format` opens on the format they met in most (Test on
a tie). A 404 reads as "not available yet" (a Worker without the route).

Player v team (`PlayerTeamCompare`): `/records/rivalry?a=<player's country>&b=<team>&p=<player>`, the
same meetings with that player's totals per format and their figure in each match instead of the
leaders. Only matches whose card is read count. A reply without `player` is a Worker that predates
`p` (it drops unknown params) and reads as "not available yet"; picking the player's own side asks
for another.

News was removed from the site (user, 2026-11-19): no `/news` pages, nav/footer links, home Top stories, team/player/series news, news alerts or `NewsArticle` JSON-LD. Old `/news` URLs 404. The Worker's `/news/*` routes, the `news` host and the `{param}` path placeholders (only news used them) are gone too.

## Records

`/records/[format]/[type]/[period]`: international leaders, plus `t20` (T20Is with every official T20 competition, as Cricinfo counts them,
built by the Worker: worker/README › Year records builder). `format` all/test/odi/t20i/t20, `type`
most-runs/-wickets/-hundreds/-fifties/-sixes/-fours, plus highest-scores and best-bowling (years only), `period` `all-time` or a year. Slugs, labels and
`parsePeriod` in `lib/records.ts`; `/records`, `/records/:format` and `/records/:format/:type`
redirect (`next.config.js`). All-time comes from the Worker's `/records/top`; a year from
`/records/year`, built by the Worker's records builder (worker/README › Year records builder), and
only years `/records/years` lists exist — any other year is a 404, and the Period menu
offers only those. `/records/[format]/[type]/all-time/[team]` is one team's list (Worker
`/records/team`): the 20 sides of `RECORD_TEAMS` (`lib/records.ts`, fixed keys and slugs), all-time only,
no Tests for a side that never played one (404). Titles say "by England players", not "for England": the
upstream files a player under one side but counts the whole career. Both pages render `components/records/RecordsView`.
The years-only kinds (`yearOnly`) rank single innings, a row an innings linking its match: no team lists,
and their `all-time` address redirects to the format's newest year.
Search finds record pages from words ("pakistan runs", "most sixes t20i", "most wickets 2019") through
`lib/recordSearch.ts`; the built years come with `/api/search-index` (`recordYears`).
`components/records/RecordsHeader` holds the heading with its Record · Team · Period menus
(`FilterSheet` on phones) and the format as `Segmented` pills under it, Share beside them; each pick is a
navigation, the menus prefetched on hover (`FilterMenu onIntent`). T20 is offered once `/records/years` lists
it, has no team lists, and its all-time page goes to the newest year until `allTime` says it is built.
A format switch on a year page
falls back to all-time where that format has no such year. Names through `/mapping`. ISR 1h,
`generateStaticParams() { return [] }`; an outage, an empty all-time list or a failed name read throws
(ISR keeps the last good page), while a finished year with nobody in a list (no T20I hundreds in 2005)
shows an empty state — only the browser's "Load more" (`components/records/RecordsTable`, pages
2–10) falls back to keys. Year tables add BBI and mark an unbeaten best score with `*`. Layout shares
`components/stats/statBoard.module.scss` with `/series/[id]/stats/[kind]`. Nav: top bar, phone More
sheet, footer. Sitemap: all-time lists, each team's runs and wickets, and the newest 10 years per format.

## Player series performance

`/players/[id]` has one "Form" section (`components/player/FormTabs`, client, 2026-10-22) with a
Recent / By series switch at the heading's right end (`SectionHead end`). Both views stay mounted
(the hidden one keeps its state) and share one Batting/Bowling pick through `useFormDiscipline`;
a URL naming `?series=` or a format opens By series. "By series" is
`components/player/PlayerSeriesSection` streamed under Suspense (an empty state when the route
fails); `SeriesPerformance` is the client part, `SeriesPicker` the searchable series listbox. Source is the Worker's
`/player/matches` (upstream `getPlayerMatches`): every innings, grouped by series then format, newest
series first, 6 series on page 0 and 3 per later page, batting (`bb=1`) and bowling (`bb=0`) as
separate lists. Figures are computed from the innings (dismissal-based average, `*` kept, Test
innings counted separately) and were checked equal to the upstream's own per-series totals on 471
series×format groups. Selection lives in `?series=&format=` written with `history.replaceState`
(no server round trip); the server reads it and pages back up to 8 pages to reach an older series.
Client pages are deduped in a module-level map. If the route fails the section is omitted.
Layout (2026-10-22, same card as Recent form): the picker trigger shows the series name with its
side, month span and formats; the card has a Batting/Bowling switch (role first; the choice
survives a series change), per format four tiles (batting runs/average/SR/highest; bowling
wickets/economy/average/best) and a `FormBars` chart captioned by match name on a tour or by
opponent in a tournament, then "Show all N innings" and "Open series" in the footer. A series
with several formats under "All" repeats tiles and chart per format under a format heading.
Format filter codes: 3 Test (the upstream also files first-class here), 1 ODI, 2 T20, 4 T10, 5 100B.

## Ball-by-ball popups

Scorecard batter/bowler rows have a ball icon (`components/match/PlayerBalls.tsx`) opening a dialog
(bottom sheet on phones) of that player's deliveries, over by over. `hooks/usePlayerBalls` keeps one
store per match+innings, filled by `getApiInningsBalls` — the whole innings in one request (see
worker README › `/match/commentary`); a live innings is re-read after 15s. `lib/playerBalls.ts`
picks a player's balls (`pf` striker / `bf` bowler on each delivery), counts faced (not wides) or
legal balls, and keeps a W on a batter's ball only when it matches their own fall of wicket (a
non-striker run-out sits on the striker's ball). Checked against the card: 123 of 125 players
exact across four matches; the two misses are balls missing from the upstream's own commentary.

## Not found vs outage

Detail pages 404 only when the id is unknown: profile/schedule readers return `null` for that
(the upstream refuses an unknown player key with a 400, which `isRejectedRequest` treats as unknown). Any
other failure throws to `app/error.tsx`, whose Retry (`hooks/useErrorRetry`) refreshes the route
before `reset()`. `generateMetadata` still swallows failures so the page itself decides.

## Caching / freshness

Worker edge TTL (per route) → Next.js per-fetch `revalidate` (ISR) → client data: live socket
first, then the long poll, plain polling underneath. With a healthy topic the list and match-extras polls drop to a
5-minute safety net (2026-10-28, was 30s/60s: missed list frames already trigger a re-read via `gap`,
and a reconnect resyncs); with neither they poll every 10s, and losing the
push reschedules at once. Entry: a page that shows the list revalidates it on mount unless the
`list` topic is live (components mounting together share one request); `useApiMatchExtras`
fetches on mount. Visibility return and socket reconnect both
revalidate over HTTP. `next.config.js` sets `experimental.staleTimes { dynamic: 0, static: 30 }`:
dynamic routes (`/series/[id]`, `/rankings`) fetch on every link navigation; static and ISR routes
(nearly all the rest, see below) may reuse a prefetch made within 30s. Back/forward replays the router copy, so `NavigationTracker` calls
`router.refresh()` after a traversal.
PWA service worker: the ball-by-ball Worker routes (`/matches/*`, `/match/card|view|story|events|scorecard|commentary`, `/live`) are left out of the service worker entirely — a saved copy rolled
scores back, and a NetworkOnly route was just an extra hop on every poll. The rest of
`/api/worker/*` (same-origin since 2026-11-04) is NetworkFirst with no network timeout (the cache answers only on a network
failure). Patterns must be RegExps — Workbox serialises matchers with `toString()`.
Series leaders (`/series/overview`, Worker TTL 30s) use a 15s revalidate while the series has a
live match; `hooks/useSeriesLeaders` re-reads them when the match Stats tab or the series page is opened,
again 8s later, then every 31s while any match in the series is live and for three reads after. The ranking pages (`/series/[id]/stats/[kind]`) are ISR:
the server hands `StatBoard` the finished matches already summed (`getApiSeriesStatSource`; final cards are held a day), and
`hooks/useSeriesStatTable` re-reads on opening (and the schedule on return to the tab) only the schedule and the cards that can still change, then the
live cards every 30s. The Worker answers with its old copy (up to 5 minutes; 15s for the match list, scorecards and the
live end of the ball feed, then it waits up to 3s for the upstream: `maxStale` in `worker/src/routes.ts`) while it fetches a new one, hence the
second read at 8s, and a reply behind what's on screen is dropped (`cardBehind`, `totalsBehind`, `leadersBehind`). The header figures and the Stats board share one leaders read (`readShared`). Series detail hands the browser the names behind its leaders (`getApiSeriesLeadersSeeded` → `SeedNames`), and a ranking page those behind its schedule and open cards (`SeriesStatSource.names`), so their first refreshes make no `/mapping` read. Rankings leave out a tour's warm-ups (`matchNo` "Tour"), as the upstream's leaders do.
The player page is ISR (1h), so its HTML can be hours old: `components/player/LiveProfile` (ranks, recent form, career)
and `SeriesPerformance` (By series) read their data again on opening through `hooks/useRefresh` — 8s later once more, on
return to the tab, and every minute while one of the player's recent matches is live. A tour's practice matches
(`matchNumber` "Tour") are dropped in `lib/api/playerMatches.ts` from both Form views, so a series total equals the ranking's.
Player Form (Recent and By series) re-reads the last six days' matches off their scorecards, since
the upstream's player records are cached for an hour and lag a live innings: on the server at render
(`withFreshForm`, `PlayerSeriesSection` via `freshCards`), then in the browser every 30s for any of
those matches the live list calls LIVE (`hooks/useLiveCards`). Shared mapping: `lib/liveFigures.ts`
(a Test's innings by the player's innings order; bowling overs → balls). The series bowling tiles
lead with Overs (Balls for The Hundred).

Rendering mode and the Vercel CPU budget (2026-11-22): the Hobby plan allows 4h of Fluid Active CPU a
month (about 8 minutes a day) and pauses **every project on the team** when it is exceeded, which
happened on 2026-11-21 (99.4% this project, spikes 17–19 Nov). Pages are therefore static or ISR, never
rendered per request:
- No server page reads `searchParams` (that makes a route dynamic). List filters and tabs are read in the
  browser after mount: `useQueryTabs(defaults, defaults, read)` with readers in `lib/urlFilters.ts`
  (home, fixtures, series, players), `MatchDetail` for `?tab=`, `FormTabs` + `SeriesPerformance` for a
  player's `?format=` / `?series=`. The HTML is the default view; a filtered link applies a moment later.
  `useQueryTabs` re-reads on every query change via `components/layout/SearchParamsBridge` (root layout,
  own `<Suspense fallback={null}>`, the only `useSearchParams()` reader; publishes to `lib/urlSearch.ts`),
  so a same-path link (footer "Fixtures" while on `/fixtures?format=t20`) resets the filters.
- A failed read inside an ISR page is cached with it. Where that matters the section falls back to the
  browser: `PlayerSeriesSection` passes `initialLists={null}` and `SeriesPerformance` loads the lists itself.
- Dynamic segments export `generateStaticParams() { return [] }` (matches, players, teams, venues,
  series stats, their OG images): nothing is built ahead, each path renders on first visit and is then
  cached for its shortest fetch `revalidate`. Match 30s, home 60s, fixtures/series 300s, player 3600s
  (scorecards 300s; the browser keeps live figures current).
- Match head-to-head is `unstable_cache`d per pairing (10 min; an empty corpus throws, so is not cached): it walks the 58-page fixture corpus. Inside `unstable_cache` neither fetches nor a nested `unstable_cache` are cached, so the page holds the corpus in memory (`heldCorpus`, 30 min; not a read with a failed page, via `getApiFixtureRangeChecked`): a new pairing costs no schedule reads (first visit 61 reads / ~1.1s → 3 / ~0.4s).
- Still dynamic: `/series/[id]` (server-rendered `?tab=` sections and `?team=` squads via Links) and
  `/rankings` (per-filter metadata for SEO), plus `/api/quiz`. Converting `/series/[id]` means rendering
  every section and switching client-side.
- Unknown ids were already a 200 + `noindex` (see TODO); now that answer is cached per path too.
New pages must keep this: no `searchParams`/`headers()`/`cookies()` in a page, every fetch with a
`revalidate`, and check `next build`'s route table shows ○ or ● for it.

Link prefetch: Next prefetches every `<Link>` in view, and each prefetch of a dynamic route is a
server render (a Vercel invocation). List links — match tiles/rows, scorecard player names, rankings,
squads, directories, leader boards, points table — and the nav, dock, footer and Compare's name links, spread `ON_INTENT` (`lib/intentPrefetch.ts`):
`prefetch={false}` plus `data-prefetch="intent"`. In Next 15 `prefetch={false}` also disables
Link's own hover/touch prefetch, so `components/layout/IntentPrefetch` (root layout, one delegated
listener) calls `router.prefetch` on hover (80ms intent delay), touchstart and focus. That is a full
prefetch, reused by the click within `staleTimes.static` (30s). Single prominent links
(score header teams/venue, hero "open match") keep default prefetch. Measured with the nav and
footer included: home 14 → 1 prefetches on load, Compare 16 → 0; the scorecard's 37 player names no longer prefetch on sight;
hovered links warm and clicks land in 60–150ms. New list links should use `ON_INTENT`.

Render dedupe: React and Next skip their per-render fetch dedupe for any fetch with a signal, and
`apiGet` always sends the timeout, so `apiGet` shares a server render's identical reads itself
(React `cache` map keyed by `revalidate|path`; each caller parses its own copy). Reads with a
caller's signal are never shared.

Home first paint: the page hands the browser the names behind its list
(`getApiMatchListSeeded` → `HomeMatches initialNames` → `seedNames`), so the first list refresh
makes no `/mapping` read. The hero shows only the newest over, so its first feed walk stops once
that over is held from its first ball (`wholeOver`): 1 read in play instead of 3–5. The server
also reads the stage match's card and newest over (`heroSeed` in `app/page.tsx`, every read at the
page's 60s revalidate) and hands them to `LiveHero` as `initialInnings`/`initialBalls` with the
card's names, so the crease is in the HTML (~0.3s instead of ~1.5–2s) and the first poll needs
no `/mapping`. Used only for the first stage match: coming back to it later, the copy is old.

Score and balls in step: `useApiMatchExtras` keeps the last 12 matches read (`heldExtras`), so home and a match page open on
what the page before had; a copy more than an over behind the match list is dropped (`leftBehind`). A pushed feed
page that leaves balls out, or without the push a card and feed at different balls (`feedLag`), is read again after 3s, 6s and 9s.
The hero and the match header show a ball as the last one only within `MAX_FEED_LAG` balls of the score.

## Fixtures

`/fixtures` (ISR 300s) calls `getApiFixtureSchedule`: Worker `/fixtures?wise=1&page=N` (edge TTL 300s, 20 rows a page), batches of 8 pages until the schedule reaches 30 days ahead (max 40 pages; stops early when the upstream runs out). All rows go to the client in one payload; `FixturesFilter` filters by gender/format/type client-side (`?gender=men|women`: the feed has no gender flag, so `lib/gender.ts` reads "Women"/"Women's"/"Womens" in the series or either side's name — the series catches TBC sides) and reveals 4 days at a time on scroll. The last, partly-read day is held back via `coveredUntil`. Team/venue/head-to-head pages use the separate `getApiFixtureRange` corpus (45 back / 12 forward, 30-minute cache).

## Automations

Rules in `lib/automations.ts`: each alert holds `triggers: TriggerKind[]` (one or more moments),
one scope and one delivery. A team, series, live-match or player scope holds `picks` (up to
`MAX_PICKS`, 10) and fires for any of them. Alerts saved with the old single `trigger`, or the old
single scope `id`/`name`, are read as one-item lists (`parseAutomations`). The Alerts page (simple creator only; the advanced builder was removed) creates one alert per submit (Select all included), edits in
place (`updateAutomation`) and deletes behind a confirm dialog (`components/ui/ConfirmDialog`, a
native `<dialog>`). The team/series picker offers current names from the live list
(`lib/alertSuggestions.ts`) and searches the remote index (series: the full catalogue, initials
like "IPL" as whole tags). Each "Who?" tab keeps its own picks until the alert is created. "What I follow" lists the followed teams and series under the
scope row (`FollowedList`; nothing followed blocks Create and links to My Cricket's team picker).
Scope `MATCH` (2026-10-27, "Live match"): matches by id, picked from `isLiveNow` matches
(`LiveMatchPicker`, each card toggles), stored name "Home vs Away". Match start doesn't apply to it, so the creator
disables that moment under `MATCH` instead of hiding the tab and saves only the moments that fit.
The Worker announces the moments (topic `events`: match start, wicket, team 50/100, tight chase, stoppage, result;
`balls:<key>`: sixes/fours/50/100) and `components/automations/AutomationEngine.tsx` checks them against the reader's
rules, which stay on the device. A hidden tab with a browser alert waiting keeps the connection up; with neither
socket nor long poll the tab asks `/match/events` every 15s. Nothing fires on the first answer; a shared ledger dedupes
across tabs, keyed per event (`event:<firing key>`), so overlapping rules send one notification.
Delivered to the notification center and,
with permission, the system tray — only while a tab is open.
Following is an alert of its own (2026-10-23, user ask): `lib/followAlerts.ts` turns the follows
into rules the engine runs beside the stored ones — a `FOLLOWED` rule (followed teams and series)
with the chosen moments, and a `PLAYER` 50/100 rule per followed player. They are built per render,
never stored, ids start `follow:` (no `recordFire`), and deliver to the browser too. Settings
(`pc.followAlerts`: on/off plus the moments switched off — Match start, Wickets, 50s and 100s, Team 50 / 100,
Close chase, Results) live in `components/follow/FollowAlertsPanel` on My Cricket and Alerts. The first Follow click asks for browser
permission (`askOnFollow`, the click is the gesture).

**Push (2026-12-28): alerts with the site closed.** "Alerts when closed" (`components/follow/PushSwitch`, in the
Notifications panel) is off until the reader turns it on. `lib/push.ts` then subscribes the browser and posts its
address and `wants`: moments by key (`*` any match, `t:`/`s:`/`m:` a team, series or match, `p:` a player), built from
the follow rules and every enabled alert with browser notifications on. Only match start, wicket, result, team 50/100
and batters' 50/100 go to the Worker; sixes, fours, close chases and stoppages stay tab-open. `PushSync` (root layout)
re-posts when follows or alerts change and once a day; nothing left to send, or switching off, deletes it on the Worker. `pc.push` holds the
switch, what was asked of the Worker and what it kept (it applies the rules, the browser only stores its answer), and addresses it hasn't confirmed deleting; whatever failed is retried. The Worker side is worker/README › Push alerts. Event keys are the engine's
own (team marks `team:<match>:<team>:<innings>:<50|100>` on both sides; a batter's is the Worker's own), used as
notification tags, and `pushSends` stops an open tab raising what the Worker has accepted to send.
A sign-up needs the service worker, which on a first visit installs only after the whole app is saved: `workerReady`
waits up to 2 minutes while that is under way, and 10 s when nothing is.
`frontend/worker/index.ts` is compiled into the service worker by next-pwa (none under `next dev`); it shows the
alert, opens its page and passes on an address the browser swaps. System notifications from an open tab go through
the service worker too, because Android refuses `new Notification`. iPhone and iPad allow push only from the Home
Screen, where storage is separate from Safari's: they get install steps instead of the switch. With no `VAPID_KEY`
on the Worker, `/push/key` is a 503 and the switch isn't drawn.

## Match quiz

Match pages get a **Quiz** tab (2026-10-26), written by Google Gemini (free tier) from scorecards.
`quizKind` (`lib/quiz.ts`, the only client-safe piece) decides which quiz a match has, on both
server and client. Everything else — sheet, prompt, schema, checks, warm-up — is `lib/quizGen.ts`,
imported only by the route, so none of it ships to the browser:

- **result** — the match is COMPLETED with a result line: five questions about this match.
- **warmup** — from 6 hours before the start (`WARMUP_WINDOW_MS`), through live play, until the
  result line arrives: each side's last finished match before this one (`lastMatches`, read from the
  45-day `getApiFixtureRange` corpus, back pages only — `forward: 0`), 3 questions from each (5 if
  both sides' last match was the same game), each question labelled with its source quiz's `label`
  ("Pakistan v England · 4th ODI · 25 Oct", built by `toQuiz` from the full match record — corpus
  rows carry no match number — via the shared `matchOrdinal` in `lib/seriesFormat.ts`). Each source match's quiz is the
  same cached result quiz, so a game is generated once however many fixtures warm up from it. No
  finished match in the corpus for either side = no tab. When the result arrives the hook refetches
  and the result quiz replaces the warm-up (the warm-up stays up meanwhile).
- none — earlier than 6 hours before the start.

- `app/api/quiz/route.ts` — `GET /api/quiz?match=<id>`, no other params (400: they would get past the CDN's copy). 404 when `quizKind` is none, when no warm-up
  source exists, or when `GEMINI_API_KEY` is unset; 503 when a result quiz fails. The kind check runs
  outside the cache so a match that isn't ready never stores a miss.
- Abuse limits (2026-11-11): a failed generation is remembered for the rest of its 15-minute window
  (`match-quiz-failed-v1`, shared across instances; `lib/quizGuard.ts`), so a match that can't be
  quizzed costs one model call a window instead of one a request; each instance starts at most 40
  generations an hour, 8 of them for any one address. Any of these answers 503 without calling the model.
- `unstable_cache` keeps one result quiz per match for 30 days (key `match-quiz-v4`; bump it to
  regenerate every quiz, and on any change to the cached shape), so each match costs one model call.
  An in-flight map in the route makes concurrent misses on one instance share a single generation
  (every open page asks at once when a result lands). A failed generation throws and caches
  nothing. CDN `s-maxage`: 1 day for a result quiz, 5 minutes for a warm-up (it must give way to the
  result quiz). A warm-up with one source failing serves the other's questions.
- `lib/quizGen.ts` — `matchSheet` turns the card into plain lines (result, player of the match, each
  innings' batting/bowling/fall of wickets, plus precomputed leaders, because the model is told not
  to do arithmetic). The model must return, per question, an `evidence` line copied from the sheet;
  `checkQuiz` drops any question whose evidence isn't in the sheet or doesn't contain the correct
  option (invented players, miscounts), plus malformed/duplicate ones, then shuffles options.
  Fewer than 3 survivors = failure. Questions take 2–4 options, fitted to the question by
  `fitOptions` against `quizCast` (the two sides + every player on the card), not trusted from the
  model: a side's answer gets exactly the two sides as options; a player's answer keeps only
  players on the card (fewer than 2 left = dropped). Added 2026-10-26 after "who won" offered the
  ground's town names (Karwan, Ajman) as teams.
- `lib/gemini.ts` — REST `generateContent` with `responseSchema` (JSON). Model `GEMINI_MODEL`,
  default alias `gemini-flash-latest` (a pinned version would silently die when Google retires it),
  given 15s; on a timeout, 404 (retired), 429 or 5xx it falls back to `gemini-flash-lite-latest`
  (30s). Measured 2026-10-26 on the free key: `gemini-3.8-flash` (= latest) hung >60s, 3.5 Flash
  ~8s, 3.5 Flash-Lite ~3–8s with good questions; `gemini-2.5-flash` 404s for new users. A fresh
  quiz takes ~8–21s, a cached one ~10ms.
- The sheet adds a `Winner:` line with the full team name — the result line uses short names, so
  "who won" answers never matched their evidence.
- Client: `hooks/useMatchQuiz` fetches once per quiz kind; the tab is offered only after
  questions arrive, so no key / quota exhausted means no tab. Title is plain "Quiz" for both kinds
  (the user asked for no "warm-up" wording). `components/match/QuizPanel` — one card:
  an on-pitch scoreboard (mown stripes; title, big count, a ball per question, green right / red
  wrong) beside the question, stacked as a band on phones. Balls carry the question number; a
  "N right · N wrong" tally sits under them. The question holds an 820px measure on wide cards.
  Options are lettered A–D; keys A–D / 1–4 answer and Enter moves on (ignored while typing in a
  field). Right pick pops, wrong pick shakes. End
  screen headline by score (all right "Perfect innings!", ≥60% "Well played!", else "Have another
  go" / 0 "Out for a duck"), review list, "Try again" unless perfect. ≥60% plays a one-off CSS
  confetti + balloons burst (`Celebration`, positions via SCSS `@for`, `cqh` units) only right
  after finishing, never on a reopened score; hidden under reduced motion.
  Picks persist in localStorage `pc.quiz` keyed by match, tied to `generatedAt`.

## Styling conventions

- SCSS Modules only; **no Tailwind, no inline styles**. Mobile-first, `min-width` breakpoints.
- Tokens/mixins in `scss/component.scss` (colors map to CSS custom properties in `global.scss`);
  light ("Outfield") is default, `data-theme="dark"` ("Floodlights") the alternative (2026-10-21).
  `sassOptions.includePaths` = `scss/`.
- Design system (2026-10-21, user asked for a friendlier look): outfield green `--signal` (#0b6e4f
  light / #3dcb92 dark), cherry `--wicket`, gold `--warn`, sky `--data` (+ `--data-ink` for text on
  it), sage-white page, white cards with `$shadow-1` (the `panel` mixin). Type: Figtree
  (`$font-sans`, body/labels) + Archivo (`$font-display`: headings, scores; `$font-data` = Archivo
  tabular figures). `$font-mono` is a legacy alias of `$font-data` — JetBrains Mono is gone.
  `eyebrow` labels are sentence case, not uppercase mono. Radii 4/8/14/20: every card is `$r-md`
  (14) with 16px padding on phones, `$r-lg` is for sheets and dialogs only. Controls are
  `$control-h` (36px). Pill tabs (`Segmented`, the match tabs) share `pill-track` / `pill-option` /
  `pill-option-on` on `--control-track` / `--control-on`. Flags and crests are `TeamBadge` everywhere
  (round, as on Home), never a page's own crest box. `SectionHead` has one look; `level` only picks
  h2/h3. Format labels are the `chip` mixin (20px tall in rows). On phones a list of rows (results,
  teams, rankings, players) is one list card with divided rows, not a stack of cards.
- `PageHeader`: its `eyebrow` (sentence case, the `eyebrow` mixin) only names what the title doesn't
  (series name, "ICC rankings", "Records", "Search"); never a label that repeats or describes the page.
  `inline` keeps a small aside (the phone filter button) beside the title on phones.
- Touch: hover looks go through `@include hover` (`(hover: hover)` only, so a tap doesn't leave them
  stuck) and controls carry their own `:active`; `global.scss` drops the grey tap flash and sets
  `touch-action: manipulation` on links, buttons and labels.
- Signature element: the home stage (`LiveHero`, `NextUpHero`) is a deep-green scoreboard with
  mown stripes — `@include on-pitch` re-points every colour token inside it (any theme), and
  `@include mown-stripes` paints a layer behind it. Tokens built with `var()` resolve where they're
  declared, so `on-pitch` restates the derived ones (`*-soft`, `--sk-*`, `--glow-signal`); add any
  new derived token there too.
- Phones (2026-10-30 audit at 375px: no page scrolls sideways): `$fs-2xs` (11px) is the floor for
  text people read, chips included; 9–10px stays only inside fixed-size badges (captain mark,
  form dots, notification count, kbd hints) and the 27px player-form bars. Small text links get
  `@include tap-area` (padding-block + equal negative margin under `pointer: coarse`), so the hit
  area grows without moving the layout; keep its pad under half the gap to the next link.
- Phone layout rules (2026-10-30, user: "professional mobile web app"): nothing important sits in a
  sideways carousel that clips its last item (LiveHero's crease is a stacked list on phones, cards
  from tablet; under 768px it shows only the striker, the bowler and two figures, with no pitch); tab rows that can overflow (match, series, series-stat tabs) use `bleed-tabs` to
  run edge to edge with only the active tab as a pill; `SectionHead` with an action puts title +
  action on line one and its controls on line two (`:has(.action)`); the `FilterSheet` trigger is
  a `$control-h` pill on phones; below desktop the footer keeps only About/Privacy/Terms (the rest
  are in the dock or its More sheet); the toaster shows one toast at a time on phones. Hiding a class passed to a
  shared component (`className` on `Segmented`) needs a scoped selector — production CSS order can
  let the shared module's `display` win (home's type filter showed on phones in prod only).
- Enforced by `npm run lint:css` (`stylelint.config.mjs`): no hex in modules (fixed colours `$white`,
  `$black`, `$warn-ink`), font sizes from `$fs-*` (`em` allowed), no `!important`, no accent bars.
  Deliberate exceptions carry `stylelint-disable-line` on the line.
- Banned patterns (CLAUDE.md): accent bars beside headings; tiny muted "View all"-style links;
  explanatory/provenance captions beside labels.
- Filters on phones (< 768px): each page keeps its inline `Segmented` filters for tablet and up
  (hidden with `phone-only`) and renders `components/ui/FilterSheet` beside them — a "Filters"
  button with an active count, opening a bottom sheet with Reset / Apply. Used on Home (competition
  only; status tabs stay visible) and match Commentary with removable chips beside the button; on
  Fixtures (the week strip stays), Series, Rankings, Records and Players (search stays) the button
  sits beside the page title, so no chips (they crushed the title at 360px).
- Heading dropdowns (2026-10-22, Rankings joined 2026-10-23 on the user's ask): page-level choices
  are `components/ui/FilterMenu` dropdowns ("Format · All ▾", `$control-h` tall) in a `.menus` span
  in the `PageHeader inline` aside, hidden on phones, where the `FilterSheet` button sits in the same
  aside beside the title. Fixtures: Format, Competition; Series list: Status (with
  counts — options take an optional `count`, shown in the open menu) and Competition. Both lit when
  not the first option; the page passes the heading text to the client filter component.
  Rankings: Gender · Format · Ranking (Batting / Bowling / All-rounder / Teams, one choice over
  `group` + `category`), in the title's order, with `highlight={false}` since no option means
  "everything". The phone sheet has the same three groups (`view` maps back to group/category).
  Player rows carry a crest: live rows from their team key (`RankingEntry.crest`), the bundled
  snapshot by country name against the team lists ("India" on a women's list → "India Women"), else
  initials; movement shows only when a rank changed; the row rating bars are tablet-up only.
  Players: Gender · Role · Format, named in the title ("Women's ODI Batters"), with the name search
  under the heading; each section shows ten
  and a "N more batters" button opens the rest.
  Records: Record · Format · Team · Period (no Period on a team's list), each pick its own page;
  `PageHeader stacked` keeps the menus under its long titles until `wide`.
- Sharing: `components/ui/ShareButton` on match (`compact`, icon only), player, team, series and records
  pages. Touch devices get the native share menu, others copy the link; it sends the page's address without
  its query, read from `window.location` on click (`SITE_URL` is server-only).
- Fixtures dates: `WeekStrip` in `FixturesFilter` — seven days from today a page, ‹ › by week,
  "All days" with the total, each day its count (multi-pick toggles as before), and the month grid
  (`FixtureCalendar`) behind a "Calendar" button at the head's end; its foot is Today + Clear.
  The Format / Competition menus are the page heading's aside: `FixturesFilter` renders the
  `PageHeader` (the page passes the eyebrow and title, and renders its own header only when the
  schedule read fails). Strings exported from a `'use client'` file arrive on the server as client
  references, so shared copy has to come in as props.
- My Cricket (2026-10-23 redesign): matches (2 columns) beside a side column of a Following card
  (teams, series, players grouped, unfollow star per row, + Teams / Players / Series) and the
  Notifications card; tablet puts the two cards side by side; following nothing shows the team
  picker alone. The old count aside and one-tap alert pills are gone.
- Series match cards (2026-10-23, `components/series/SeriesMatchStrip`): one card per match in the
  progress panel — "Match N", "2nd ODI" in a multi-format tour (each format numbers from 1), or
  The upstream's own name ("Final", "1st Semi Final"); both sides, winner ticked; the margin, "Live now", or
  the date (the time joins it once the card is ≥140px, a container query). The first upcoming match
  is tinted `--data` with "Next". A horizontal scroller (fade edges, thin bar for fine pointers)
  that scrolls itself to the live/next match with the last result beside it. Replaced the numbered
  boxes, their legend and the "Next" footer.
- Match rows (`UpcomingRail`, every page): the format chip leads the sides (on phones it moves to
  the series line so both sides keep one line); no venue anywhere (user ask); `inSeries` drops the
  series name on the series page; `multiFormat={false}` drops a chip every match shares; `split` cuts
  between days and puts the rest behind "N more fixtures". Day titles are smaller in plain (no-timeline)
  rails, which sit under a section heading. `ResultList` leads with the format chip (`inSeries`,
  `multiFormat` likewise); cards from tablet up, one divided list card on phones.
  `SectionHead end` pushes heading controls to the far end (Career, Form).
- Server Components by default; `'use client'` only when needed. Few comments — only non-obvious *why*.
- Live vs stumps: the ticker, stage, Insights and live counts filter with `isLiveNow`
  (`lib/matchState.ts`). `isAtStumps` matches are in Home's All tab only (not Live) and get a
  "Stumps" tag/section in search. This has flip-flopped; the 2026-10-07 user rule is final. Don't filter on
  `status === 'LIVE'` for anything a reader sees as "live".
- `MatchFormat` includes 'HUNDRED' (since 2026-10-30; was folded into T20): `toMatchFormat` by
  `ballsPerOver`/label, schedule `ft` 5; chip and label "Hundred".
- Format chips go through `matchFormat` / `meetingFormat` (`lib/seriesFormat.ts`): the upstream files every
  multi-day match as a Test, and `isUnofficialTest` (`lib/matchType.ts`) relabels one that is not
  between two senior full-member sides as "Multi-day" (series: `unofficialTests`). National
  qualifiers stack when classifying international ("Pakistan U19 Women" → Pakistan).
- `next/og` images (`app/opengraph-image.tsx`, `twitter-image.tsx`, `apple-icon.tsx`,
  `app/icons/[size]` for the manifest) use `style` objects: Satori has no stylesheet support. This
  is the only exception to the no-inline-styles rule.
- Match centre tab is `?tab=` (`MATCH_TAB_KEYS`), read by `MatchDetail` after mount (the page is ISR) and
  written with `history.replaceState` (a router navigation would re-render the page on the server).
- Series rows (`SeriesCard`): no status chip (the list is grouped by status); the format chip sits
  beside the dates; fixed progress column from tablet up so every section lines up.
- The brand green has two roles: `$signal` is a fill behind `$signal-ink` text (buttons, badges, the
  six token); `$signal-mark` is the green as a mark on its own (live dots, rails, chart
  fills/strokes, nav underlines, focus outlines, `--tone`). Both meet 3:1 on the page.
- Dynamic module lookups (`styles[state.family]`) always end `?? ''`: a family without a rule
  otherwise prints the class "undefined".
- Two CSS modules on one element tie on specificity and the build's stylesheet order picks the
  winner (it differs between builds). A component that takes a `className` must not set the same
  property itself — see `BackButton` (`.spaced` only when no class is passed) and the scorecard
  (`td.top`, `.table .left`).

## Next.js 15 notes (2026-11-12)

- `params` and `searchParams` are Promises in pages, `generateMetadata` and route handlers: each takes `props`
  and awaits them on its first lines. `opengraph-image` still gets `params` as a plain object in 15 (a Promise in 16).
- `fetch` is no longer cached unless asked: every `apiGet` call passes `revalidate`. A read added without one
  is uncached and reaches the Worker on every render.
- GET route handlers are dynamic by default; `/api/search-index` and `/api/search-players` stay prerendered
  through `export const revalidate`.
- React 19 types: `useRef` needs an initial value, and a ref passed to a hook is `RefObject<T | null>`.
- `next lint` still works but is deprecated (removed in 16); the build still uses webpack, which `next-pwa` needs.

## Security

Audit and remediation 2026-11-11: `SECURITY_AUDIT_2026-11-11.md` (findings PC-01…PC-14, status table at its top).

- No accounts, cookies or server-side user data: the exposure is availability and abuse of the upstream, not data.
- Response headers come from `next.config.js` `headers()`: a static CSP (production builds only — `next dev`
  needs eval), `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`,
  `Permissions-Policy`; `poweredByHeader` off. The CSP allows script and connections to this origin and the
  Worker only (`connect-src` is built from `NEXT_PUBLIC_WORKER_URL` / `NEXT_PUBLIC_LIVE_WS_URL`), images from
  any https host, no frames. **A new third-party script, API or embed needs its origin added there**, or the
  browser blocks it. Preview deployments also allow the Vercel toolbar's origins.
- Ids from a URL are checked with `isKey` (`lib/api/names.ts`) inside the loaders (`getApiPlayerProfile`,
  `getApiTeamProfile`, `getApiSeriesSchedule`, `getApiArchivedMatch`, `parseScheduledMatchId`, the venue page),
  so a malformed id is a not-found with no request made. The Worker enforces the same pattern.
- Stored notification links must start with a single `/` (`parseNotifications`): `//host` is another site.
- Worker limits: see Worker above. Quiz limits: see Match quiz.
- Tests: `frontend/tests/{securityHeaders,keys,quizGuard,notifications}.test.ts`; `worker/tests/*.test.ts`.
- Not fixable in code: the Worker's daily request allowance (needs a Cloudflare rate-limiting rule on a custom
  domain), Vercel Firewall limits, a quota cap on the Gemini key.
- Next.js 15.5 (15.5.31, 2026-12-29) / React 19 since 2026-11-12 (PC-01: 14.2.35 was the last 14.x and had 25 unpatched advisories).

## SEO

- Every page's metadata goes through `pageMeta` (`lib/seo.ts`): title, description, canonical
  (`alternates.canonical`, query-free), full `openGraph` + `twitter`, optional
  `noindex`. In Next 14 a page-level `openGraph` replaces the root's wholesale, image included, so
  `pageMeta` always sets images (default `/opengraph-image`). `images: 'segment'` leaves them to the
  route's own `opengraph-image.tsx` (only `/matches/[id]` has one: `shareCard` in `lib/brandImage.tsx`).
- Unknown ids answer 200: the root `app/loading.tsx` flushes the shell before any `notFound()`, including one
  thrown from `generateMetadata` (tried 2026-11-10 on a production build — still 200). The not-found render
  carries Next's own `noindex` meta and the "Page not found" title, so nothing is indexed; a real 404 status
  needs the loading boundaries dropped on detail routes or a middleware existence check (TODO, user's call).
  `not-found.tsx` sets its title (don't add `robots`: Next already injects `noindex`) and an h1 via
  `EmptyState titleAs="h1"`.
- One h1 per document: a loading skeleton streams into the same HTML as the page, so skeleton headers use
  `PageHeader titleAs="p"` (same look, no second h1).
- `robots.ts` disallows `/api/` and `/search` (internal search results); everything else relies on `noindex`.
  AI-training and scraper crawlers (`BLOCKED_CRAWLERS`: GPTBot, CCBot, Bytespider…) are disallowed
  site-wide; search engines are not. `/terms` forbids automated collection.
- Search Console / Bing verification tags come from `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION`
  (root layout `verification`), so verifying is a Vercel env var, not a code change. OG locale is `en_GB`.
- `noindex`: `/my`, `/automations`, `/search`, `/insights`.
- Rankings: each of the 20 ICC lists is its own indexable URL via the query (`lib/rankingsPages.ts`):
  `rankingsPath` drops defaults (and `category` on team lists) for the canonical, `rankingsMeta` names
  the list ("ICC Women's T20I Team Rankings"). Each list is still a cached page, not a render per
  visit: `rankingsRewrites` in `next.config.js` (beforeFiles, keyed on which params are present and
  their exact values) sends `/rankings?…` to `/rankings/view/[group]/[format]/[gender]/[category]`
  (36 prerendered pages, 1h, `dynamicParams = false`); the URL shown stays the query. A value the rules
  don't know (`?format=T20I`) lands on `/rankings`, and `RankingsView` reads the URL after mount.
  Filter switching is `useQueryTabs` (no server read).
- Share cards (`shareCard`): `/matches/[id]`, `/teams/[key]`, `/players/[id]` each have an `opengraph-image.tsx`.
- Finished and live matches: the page reads the view on the server (`getApiMatchView`,
  1h finished, 30s live; the finished read adds `final=1`, which the Worker drops, because Next keys
  its fetch cache by URL alone and would hand it a live read's pre-finish copy for the hour) and seeds
  `MatchDetail` (`seedOf` drops what the page doesn't show, → `useApiMatchExtras({ initial })`), so the crease, card
  and figures are in the HTML, named. The Live and Commentary tabs' innings depth comes from
  `useApiCommentaryHistory`, the graph and key moments from `useMatchStory`. The Summary tab shows `TopPerformers` (top two bats + best bowler per innings, linked).
- `/about` and `/privacy` (`components/info/InfoPage`), linked from the footer's PulseCrease column.
  `CONTACT_EMAIL` in `lib/site.ts` is null (user, 2026-11-10: no public address yet); set it and the
  contact lines appear on both pages. Privacy copy describes what the code stores — update it with any
  new `createPersisted` key, cookie, analytics or third-party call.
- JSON-LD (`lib/structuredData.ts`, rendered by `components/seo/JsonLd.tsx`): `Organization` +
  `WebSite` with `SearchAction` in the root layout; `SportsEvent` on matches; `Person`, `SportsTeam`,
  `StadiumOrArena`; `BreadcrumbList` on every detail page.
- Home passes its server-read match list to `HomeMatches` → `useApiMatches({ initial })`, so the
  match links are in the HTML crawlers get.
- `sitemap.ts` (hourly): live list + the 45-back/12-forward fixture corpus (real match keys only, no
  `fx-` previews), their series (+ most-runs/most-wickets stats once a match is played), teams and
  venues, ICC-ranked players and teams, the 20 rankings lists, /about and /privacy.
  Deduped; ≈1.85k URLs on 2026-11-10.

## Key design decisions

- **Retired the backend**: it served hand-seeded, un-maintained data; the Worker covers everything live.
- **Derived figures are window-bounded** (~7 weeks back, 2 ahead) and all callers share one window
  so they share cache entries.
- **Unattributable results are counted separately, never guessed** (`attributeResult` exact
  full/short name match only).
- **No average first-innings score**: schedule scores are per team, not per innings.
- **Production build fails** if `NEXT_PUBLIC_WORKER_URL` points at localhost (it is inlined
  into the client bundle). Local Worker dev uses `npm run local` / `.env.wrangler.local`, never `.env.local`.
- **Image optimizer off** (`images.unoptimized`, 2026-11-11): nothing uses `next/image`, and an open
  `/_next/image` is a resizing proxy for anyone. Adding `next/image` means allowlisting hosts again.
- Series stat tables: `seriesStatRows` reads every card once; `getApiSeriesStatTables` ranks several
  kinds off that single read.

## External services

- Upstream internal APIs (undocumented, likely against ToS — personal project caveat in worker README).
- Cloudflare Workers (`pulsecrease-api.pulse-cricket.workers.dev`).
- Vercel (frontend, root `frontend/`), Vercel Web Analytics.
- Google Gemini API, free tier (match quiz). Key `GEMINI_API_KEY` (server-only, `.env.local` + Vercel env); optional `GEMINI_MODEL`.
- Git remote: `git@github.com:mianhanan56/cricket-site.git`.
