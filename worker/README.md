# PulseCrease Worker

Cloudflare Worker sitting between the frontend and the upstream's internal APIs.

```
browser / Next.js SSR  ──▶  Worker (allowlist + cache + CORS)  ──▶  upstream backends
```

Allowlist, per-route TTL, stale-while-revalidate and CORS, plus a WebSocket live
hub (`src/live.ts`). Read [Caveats](#caveats) before depending on it.

## Read this first

The upstream publishes **no public API and no documentation**. Everything in
`src/routes.ts` was derived by reading what the upstream's own Angular bundle calls, and
verified by hand against the live hosts. That has consequences:

- **It is undocumented, so it will break without warning.** Endpoint paths,
  payload shapes and the single-letter response keys can change whenever the upstream
  ships. Nothing here is a contract.
- **It is very likely against the upstream's terms of service.** That is your call to
  make, not the Worker's. If this becomes anything more than a personal project,
  get a licensed feed.
- **No bot-protection circumvention.** The Worker sends the upstream site as
  its `Origin`/`Referer` because their hosts 400 with `Invalid Host header` otherwise; those
  are the headers a browser on their own site already sends. If the upstream adds a real
  challenge, the answer is to stop, not to defeat it.

## The upstreams

The upstream does not have one API. Which host serves an endpoint depends on which
Angular service calls it — the names below are the upstream's own config keys.

| Key | Host | Serves |
|---|---|---|
| `oc` | `oc.crickapi.com` | the default base — rankings, mapping, series, player, team |
| `stats` | `stats.crickapi.com` | stats and detailed rankings |
| `content` | `content.crickapi.com` | ball-by-ball commentary |
| `php` | `api.goscorer.com/api/v3` | legacy PHP tier — the live match list |
| `graphql` | `crickapi.com/graphql` | the records query behind their stats page |

Guessing wrong gets you `{"error":"Invalid Host header"}`, which is the single
most confusing failure here: it means wrong *host*, not wrong path.

## Routes

Every route is a plain **GET** with query params, even when the upstream wants a
POST with a JSON body. The Worker does the translation, so responses stay
cacheable and the frontend stays simple.

| Worker route | Upstream | TTL | Params |
|---|---|---|---|
| `/matches/list` | the same read, decoded and named (`src/matches`) — what the site uses | 2s | — |
| `/matches/live` | `GET php /getLiveMatches` | 2s | — |
| `/match/card` | `/match/scorecard`, decoded and named (`src/match`) | 5s | `key`; `perOver` 4–10; `live` 0/1 |
| `/match/view` | card and newest balls, with the figures read off them | 5s | `key`; `format` TEST/ODI/T20/T10/HUNDRED, used once the match has left the list |
| `/match/story` | graph and key moments, from whole innings | 5s | as `/match/view` |
| `/match/events` | the hub's `events` topic, or with `key` that match's `balls` topic, for tabs the live channel can't reach | 10s | `key`, optional |
| `/rankings` | `POST oc /ranking/rankingFront` | 1h | `category` 0=test 1=odi 2=t20, `gender` 0=men 1=women, `play` |
| `/mapping` | `POST oc /mapping/getHomeMapData` | 6h | `t` teams, `v` venues, `s` series, `p` players, `u` umpires — comma-separated keys |
| `/fixtures` | `POST stats /fixture/getFixture` | 5m | `wise` 1=date 2=series 3=team, `page` (negative = past), `gender`, `format`, `level` — see below |
| `/rankings/players` | `POST oc /ranking/getRanking` | 1h | `category`, `play`, `type`, `gender`, `page` — **strings**, see below |
| `/match/info` | `GET php /getIV4` | 5m | `key` — match f_key. Pre-match squads, captain/keeper, broadcast, weather |
| `/player/overview` | `POST stats /player/getPlayerOverview` | 1m | `key` — player f_key. Profile, career stats, recent form — see below |
| `/player/matches` | `POST stats /player/getPlayerMatches` | 1m | `key`, `ft` (0 all, 1 ODI, 2 T20, 3 Test, 4 T10, 5 100B), `bb` (1 batting, 0 bowling), `page` — every innings, grouped by series |
| `/series/matches` | `POST oc /seriesInside/getMatchForSeriesID` | 5m | `key` — series f_key. Every match in the series, by date |
| `/series/table` | `POST oc /seriesInside/getPTableForSeriesID` | 5m | `key` — series f_key. Standings, one entry per group — see below |
| `/series/squads` | `POST oc /seriesInside/getSqaudForSeriesID` | 1h | `key` — series f_key. Squads by team, players as f_keys |
| `/series/overview` | `POST stats /series/getSeriesOverview` | 30s | `key` — series f_key. Series overview; `i4` holds the tournament leaders — see below |
| `/team/matches` | `POST oc /teamInside/getMatchForTeamID` | 5m | `key` — team f_key. The team's fixtures, grouped by series |
| `/records/top` | `POST graphql /graphql` (`getFinalData`) | 1h | `type` 0 runs 1 wickets 2 50s 3 6s 4 4s 6 100s, `format` -1 all 1 ODI 2 T20I 3 Test, `page` 1–10 — all-time international leaders, 10 a page |
| `/records/team` | the same query | 1h | `team` — team f_key, required; the rest as `/records/top`. The leaders among players the upstream files under that team, with their whole careers: Eoin Morgan is England's and his total includes Ireland. An empty list is a real answer |

`/records/top` and `/records/team` send one fixed GraphQL query (`RECORDS_QUERY` in `src/routes.ts`); callers only
pick the variables. GraphQL reports failures as a 200 with `errors` (or with no `getFinalData`), so the route's `failed`
check turns that into a 502 that is never cached. Type 5 (strike rate) fails upstream with an
SQL error, and the bowling `inns` and `t` fields are wrong against known careers, so all three
are left out. The query also filters by series (`sea` = series key, `stid`/`is_t`) and venue;
only internationals across all seasons are wired up. The team filter is its own route because
unknown params are dropped: an older Worker would answer `/records/top?team=` with everyone's list.

`/records/year`, `/records/years`, `/records/t20` and `/records/status` don't reach the upstream: the
records builder answers them from its own store (see "Year records builder").

Params are typed and bounded. Unknown params (`utm_source` and friends) are
dropped rather than rejected, so a decorated URL still hits the same cache
entry. Bad values get a 400 that names the param, never the value sent:

```bash
curl 'localhost:8788/rankings?category=9'
# {"error":"Param 'category' must be one of 0, 1, 2","path":"/rankings"}
```

Every string goes upstream as sent, so every string param has a set of values or a
pattern (the `ParamSpec` types make leaving both out a compile error). Keys are
`[A-Za-z0-9]{1,12}`, the commentary cursor is digits, and a `/mapping` list drops any
item that is not a key. A new route needs the same.

What a caller is told is deliberately little. `/` and `/health` answer
`{"status":"ok"}`; an unknown path answers `{"error":"Not found"}`; a failed upstream
call answers `{"error":"Upstream error","status":<upstream status>}` (the frontend
reads `status` to tell "unknown key" from an outage). The upstream's URL and its own
error text go to the Worker log (`npm run tail`), not to the response.

An upstream 400 or 404 is held in the edge cache for 60 seconds, so a key it refuses is
asked for once a minute, not once a request. Any other status (401/403 included — a block
is an outage, not a missing page) is not held, and a refusal
that arrives during a background refresh never replaces the body being served.

## Response shapes

The upstream answers in single-letter keys (`c1`, `t1f`, `j`). Every route renames them
to plain camelCase before the body is cached or pushed over `/live`, and drops the
fields the frontend never reads. Values are passed on exactly as sent — packed
strings like `"282/6(50.0"`, `^`-prefixed keys and numeric codes are still decoded
in [`frontend/lib/api`](../frontend/lib/api). The match list is the exception:
[`src/matches/`](src/matches) decodes it here, and `/matches/list` answers with the site's own `Match` objects.
So is match detail: [`src/match/`](src/match) answers `/match/card`, `/match/view` and `/match/story`.

```
upstream  {"b":"4","o":"6.5","c1":"Simelane to Hamza","pf":"HJ","fv":16,"tsl":"…"}
Worker    {"outcome":"4","over":"6.5","headline":"Simelane to Hamza","strikerKey":"HJ"}
```

The rename tables are [`src/shapes/`](src/shapes), one file per group of routes,
built with the helpers in [`src/shape.ts`](src/shape.ts) (`fields` keeps only the
listed keys, `keyed` keeps an id-keyed object's keys). They are the reference for
what each name means. The sections below describe the **upstream's** keys, which is
what the shapes read.

- Entity keys end in `Key` (`team1Key`, `seriesKey`, `playerKey`), epoch-ms times in
  `Time` (`startTime`).
- `/matches/live` stays an object keyed by match id — the live hub diffs it per match.
- `/match/commentary` reuses letters per row `type` (`s` is a score on a ball, a
  milestone on `pm`, sixes on a wicket card), so it has one table per row type.
- `/match/scorecard` batting lines keep the field after the first `/`: the batter's average and strike
  rate from before the match, in its format (a league's own figures for a league match), `-` or zeros for
  none. Many domestic cards, T20 included, have none.
- Changing a shape changes what is cached: bump `SHAPE_VERSION` in `src/shape.ts`
  so the edge cache never serves a body in the old shape. The frontend must ship
  in step — deploy the Worker first, then the site.

## Fixtures and pagination

`/fixtures` is the whole schedule, past and future. It is on **`stats`**, not
`oc` — the upstream builds it from `baseNewUrl`, so probing `oc` for `/fixture/getFixture`
only ever 404s.

Upstream wants `{tl,type,page,wise,lang,formatType}`. `tl` is a three-slot filter
array holding ids from the upstream's own dropdowns, which the Worker assembles from three
named params:

| Param | Slot | Values |
|---|---|---|
| `gender` | `tl[0]` | 0 all, 5 men, 6 women |
| `format` | `tl[1]` | 0 all, 1 ODI, 2 T20, 3 Test, 4 T10, 5 100B |
| `level` | `tl[2]` | 0 all, 7 international, 8 domestic |

`type` and `formatType` are inert on the wire — their UI uses them for labels, not
filtering — so they are pinned upstream and not exposed.

**Pagination depends on `wise`:**

- `wise=1` (default) — date-wise. Flat array, **20 matches per page**, covering
  two or three days. `page=0` starts today, and `page` goes **negative** for
  matches already played (`-1` is the days just before today).
- `wise=2` — series-wise. Object keyed by month (`"August 2026"`), one or two
  months per page, negative for past.
- `wise=3` — team-wise. Object keyed by team id, ~1900 keys, and it **ignores
  `page`** — one call returns the whole set.

`page` is bounded to ±60, which at 20 a page is already about four months either
side of today; unbounded page numbers would mean unbounded cache entries. Team,
series and venue keys in the response (`t1f`, `t2f`, `sf`, `vf`) resolve through
`/mapping` like everything else.

```bash
curl 'localhost:8788/fixtures'                        # today onward
curl 'localhost:8788/fixtures?page=-1'                # yesterday and before
curl 'localhost:8788/fixtures?format=3&level=7'       # international Tests
curl 'localhost:8788/fixtures?wise=2&page=1'          # next month, by series
```

## Player rankings

`/rankings/players` was the last thing here to come off hand-maintained data, and
it is worth recording why it took so long. The endpoint is
`POST oc/ranking/getRanking`, and unlike the rest of the upstream's API it takes **string**
params — but not the ones you would guess:

| Param | Values | What it actually selects |
|---|---|---|
| `category` | `player`, `team` | player-vs-team, **not** the discipline |
| `play` | `batting`, `bowling`, `allrounder`, `team` | the discipline |
| `type` | `test`, `odi`, `t20` | the format (`t20`, not `t20i`) |
| `gender` | `men`, `women` | |
| `page` | `1` | |

Sending the natural `category=batting` gets you
`{"error":{"status":500,"message":"category.toLowerCase is not a function"}}` with
numeric enums, or a silent empty body with strings. Guessing the format field
name gets `"format of game is missing from request"` forever, because it is
called `type`. These names came out of the upstream's own lazy-loaded rankings chunk,
where the request is built as `{category, gender, type, play, page}`:

```bash
curl -s "https://crex.com/runtime-es2015.<hash>.js" | grep -oE '38:"[a-z0-9]+"'
curl -s "https://crex.com/38-es2015.<hash>.js" > r38.js
grep -oE 'r_inside\s*=\s*\{[^}]+' r38.js
```

Rows are keyed, not named — `pf` is a player f_key, `tf` a team's, `r` the
rating, `pos` the position, `pr` the previous position (which is how the upstream draws
its up/down arrow). Resolve `pf`/`tf` through `/mapping`; the frontend does it in
one call for every key across all fifteen lists.

There is no "all rankings" call, so the frontend fans out over the fifteen lists
the ICC publishes (not eighteen — no Women's Test). At a 1h TTL that is one burst
an hour regardless of traffic.

## Player profiles

`/player/overview?key=<player f_key>` is a whole career in one call — and it was
the last endpoint here that looked impossible. Two things hid it:

- **It is on `stats`, not `oc`.** The upstream's profile service builds the URL from
  `newBaseUrl`, so probing `oc` for anything under `/player/` only ever 404s.
- **The body key is `pf`**, not the `fkey`/`key` every other keyed route here
  wants. It is the same player f_key `/mapping` and `/rankings/players` speak.

The call site is in the upstream's lazy-loaded profile chunk, where the route resolver is
literally `this.profileService.getPlayerOverview({pf: this.playerFkey})`:

```bash
curl -s "https://crex.com/runtime-es2015.<hash>.js" | grep -oE '[0-9]+:"[a-f0-9]{20}"'
# download the chunks, then
grep -l getPlayerOverview *.js
```

The response is one object with six top-level keys:

| Key | Holds |
|---|---|
| `a.bsi` | basic info — `fn` name, `dob`, `pob` birthplace, `h` height, `n` nationality, `bts`/`bwl` bats/bowls, `bp` batting position, `bs` 1=pace 2=spin, `rl` role, `tm` teams, `p` bio HTML |
| `a.sts` | career stats: `bt` batting rows, `bl` bowling rows, one per competition × format, each with the debut (`btd`/`bod`) |
| `b` | ICC ranking positions — `{ft, pos, type}` |
| `c.btf` / `c.bof` | the last ten batting / bowling innings |
| `d` | teams under contract; `h` the competitions they have figures in |
| `t` | social video embeds — not used |

**Formats are a pair, not a field.** Every stats and form row carries `st` (the
competition) and a format (`ft` on career rows, `mt` on form rows), and the label
comes from both together: `st=1, ft=3` is a Test, `st=5` is the IPL, `st=20` the
T20 Blast. `playerFormatLabel` in
[`frontend/lib/api`](../frontend/lib/api) is a transcription of the upstream's own
`seriesFormatDecision`, which is the only place that mapping is written down.

The bio in `a.bsi.p` is Google-Docs HTML — inline styles, `<span>` soup and all.
The site doesn't show it, so the shape drops it.

```bash
curl 'localhost:8788/player/overview?key=1IG'
```

`/player/matches?key=<f_key>&ft=0&bb=1&page=0` is the upstream's player "Matches" tab
(`getPlayerMathes` in the same chunk — their spelling). It is a list of series,
newest start first: page 0 holds six and every later page three, so a short page
is the last one. Each series is `{sf, st, pft, sd, ed, d}` — series key,
competition, the player's side, start and end — and `d` holds one group per
format (`f`) with the upstream's own totals (`tsr`/`ic`/`sav`… batting, `tsw`/`sec`…
bowling) and `ir`, every innings: `mf` match key, `mn` match number (`^0` final,
`^e` eliminator…), `i` the player's 1st/2nd innings of the match, `r`/`b`, `di`
1 dismissed / 0 not out, `w` wickets on bowling rows, `vs` the opposition, `d`
the date. The totals agree with the innings exactly, which is how the frontend's
series figures were checked.

## Standings, squads and team fixtures

Three routes that all live on the upstream's `*Inside` services, and all take the same
`{fkey}` body — so once one of them was working the other two were a single
probe each. Worth recording, because the four `/series/*` and `/team/*` paths in
The upstream's bundle that look like they should serve this all 404.

`/series/table` is the odd one out in this whole Worker: its response is
**named**, not single-lettered. `P W L NR Pts NRR` are the upstream's own column
headings — sent as strings even where they are numbers.

It is also an **array of groups**, not a table. A league sends one entry; a World
Cup group stage sends one per group, each with its own `g_name` and `pt_info`.
Reading `[0].pt_info` and stopping there is what would quietly merge Group A into
Group B.

| Field | Holds |
|---|---|
| `rank` | the upstream's own ordering — **not** the array order, which arrives unsorted |
| `rf` | last five results, oldest first: `["W","L","W","W","W"]` |
| `qualified` / `eliminated` | through to the knockouts, or out of it |
| `is_winner` | lifted the trophy |
| `cuprate` | the upstream's qualification-chance figure; `"--"` where it has none |
| `team_fkey` | resolves through `/mapping` like every other team key |

`/series/squads` keeps the upstream's typo — `getSqaudForSeriesID`. The correctly-spelled
path 404s, so the misspelling is part of the contract. Players arrive as f_keys:
`pf` the squad, `c` captain, `vc` vice-captain, `f` overseas, `iw` keeper.

`/series/overview` is the only endpoint that answers "who has the most runs in
this tournament". It is on `stats`, not `oc` — every `oc`
`seriesInside/get*StatsForSeriesID` spelling 404s — and its body key is `sf`, not
the `fkey` the rest of the series family takes; `fkey` reaches the payload
validator and 400s with `Request Payload Error!`.

The response is the whole series overview, `i1`–`i9`. `i4.i` is the part worth
having: keyed by format id, each entry holding the leaders as **one-entry
arrays**.

| Field | Holds |
|---|---|
| `mr` / `mw` | most runs, most wickets — the orange and purple caps |
| `hs` / `bf` | highest individual score, best bowling figures (`"17/5"`) |
| `ms` / `mf` / `md` | most sixes, fours, dot balls |
| `bsr` / `bec` | best strike rate (`r` = the runs it came off), best economy (`w` = wickets) |
| `mfp` | most fantasy points |
| `totals` | the tournament's own `t4` / `t6` — fours and sixes hit in it |
| `pf` / `tf` | player and team f_keys, resolving through `/mapping` |
| `bi` | innings the leader has batted or bowled in |

`/team/matches` is narrower than its name: it returns a team's *scheduled*
matches grouped by series key, so a side between tournaments can answer with
almost nothing, and a side mid-league answers with only that league. Past results
come from `/fixtures`' negative pages instead, which carry `result` (enough to
reconstruct who batted first from the wording). They also carry scores (`s1`/`s2`,
`o1`/`o2`), which nothing reads, so the shape drops them.

```bash
curl 'localhost:8788/series/table?key=2E2'
curl 'localhost:8788/series/squads?key=2E2'
curl 'localhost:8788/series/overview?key=2AW'
curl 'localhost:8788/team/matches?key=2Y'
```

## Local development

```bash
cd worker
npm install
npm run dev              # http://localhost:8788
curl localhost:8788/health
```

Port 8788. No secrets, no
`.dev.vars` (push alerts alone need one, see Push alerts) — every upstream endpoint here is unauthenticated. The allowlist, not a
token, is what stops a stranger who finds your Worker URL from using it as an
open relay into the upstream's API.

A Worker answering on `localhost` accepts `http://localhost:*` origins by itself, so
`ALLOWED_ORIGINS` lists production origins only.

```bash
npm test                 # param rules, hub rules and the request handler (bundled with esbuild, run on node:test)
npm run typecheck
```

## Deploy

```bash
npm run deploy
```

Then add your production domain to `ALLOWED_ORIGINS` in `wrangler.toml`. Logs:
`npm run tail`.

`wrangler.toml` binds a rate limiter (`RATE_LIMITER`, 3000 requests a minute per
calling address) that every request passes before its route. It stops a flood from
one address; it does not protect the account's daily request allowance, because a
refused request is still a request. That needs a Cloudflare rate-limiting rule in
front of the Worker, which means serving it from a custom domain instead of
`workers.dev`. If a deploy rejects the binding, remove the `[[ratelimits]]` block —
the code runs without it.

Two lower limits count only what the edge cache can't answer or has to renew, since made-up keys
miss it every time: `COLD_LIMITER` (1000 a minute: every route that calls the upstream) and `HEAVY_LIMITER` (120 a
minute: `/match/story` and `/records/year|years|rivalry|status`). One batter v bowler comparison is up to ~200
cold reads, so don't set the first much lower. The site's own renders are not counted.

### Rate limits and the site lock

Browsers reach the Worker through the site's `/api/worker` rewrite and server renders
call it from Vercel functions, so on its own the limiter sees Vercel's addresses and
every reader shares one bucket. With a shared secret the site says who is calling:
`frontend/middleware.ts` adds `x-pulse-proxy-secret` and the reader's address
(`x-pulse-client-ip`) to every `/api/worker/*` request, and server-side reads
(`frontend/lib/api/client.ts`) add the secret alone. The Worker then counts a proxied
request against the reader's address and leaves a server read unlimited (one shared
bucket for renders would let anyone drain it with uncached pages). Every per-address limit
counts an IPv6 reader by /64 (`src/address.ts`): one connection can pick any address in its own.

Once the Worker has the secret it is also **locked to the site**: every data route answers
403 `{error:'Forbidden'}` without a matching `x-pulse-proxy-secret`, so a script calling
`workers.dev` directly gets nothing. `/health` and CORS preflights stay open. The live
socket dials the Worker from the browser and can't carry the secret; it keeps its origin
check and now also refuses a dial with no `Origin` (browsers always send one). A Worker
without the secret (`wrangler dev`) is not locked.

```bash
openssl rand -hex 32                       # the secret
npx wrangler secret put WORKER_PROXY_SECRET   # paste it
# Vercel → Project → Settings → Environment Variables:
#   WORKER_PROXY_SECRET = the same value (Production + Preview; never NEXT_PUBLIC_)
```

Order matters, because the Worker locks as soon as it has the secret: set it in Vercel and
redeploy the site first, then `wrangler secret put`, then deploy the Worker. The other way
round, every page fails until the site catches up. Right after locking, check both paths:
`curl https://<site>/api/worker/matches/live` must be 200 (the browser path: middleware headers
through the rewrite), and the same route on `workers.dev` must be 403. If the site path is 403,
roll back with `npx wrangler secret delete WORKER_PROXY_SECRET`. Running the site or
`npm run check:live` locally against the deployed Worker then needs the same value as
`WORKER_PROXY_SECRET` in `frontend/.env.local`.

The lock closes `workers.dev`, not the site's own `/api/worker/*` proxy: a scraper can still read
through it, rate-limited per address but billed to Vercel. Vercel Firewall rate limits on
`/api/*` (TODO.md) are what cap that.

The first deploy with the live hub applies the `v1` migration in `wrangler.toml`,
which creates the `LiveHub` Durable Object class (SQLite-backed, so it works on
the free plan). `v2` creates `RecordsBuilder` and `v3` `PushHub`.

## Live hub (`/live`)

A WebSocket endpoint served by one Durable Object (`src/live.ts`). The browser
opens one socket and subscribes to topics; the hub polls the upstream once per topic for
every connected socket and sends only what changed.

| Topic | Source | Sent |
| --- | --- | --- |
| `list` | `/matches/live`, decoded | a snapshot on subscribe, then per-match diffs (`changed`, `removed`), in `matches:*` frames |
| `matches` | `/matches/live` as sent, on the same read; for pages opened before `list` | the same |
| `match:<matchKey>` | card and newest feed page | the view, when it changes; `null` in place of a finished innings unchanged for a minute |
| `events` | the `list` read | recent alert moments (start, wicket, team 50/100, close chase, stoppage, result), each with a stable `key` |
| `balls:<matchKey>` | newest feed page | the same for sixes, fours and batters' 50s and 100s |
| `card:<matchKey>` | `/match/scorecard`; for pages opened before `match:` | the whole body, when it changes |
| `feed:<matchKey>` | `/match/commentary` (newest page); likewise | the whole page, when it changes |

Topics of one match that fall due together share their reads.

```text
client → {"type":"subscribe","topics":["list","match:14NE"]}
client → {"type":"unsubscribe","topics":["match:14NE"]}
client → {"type":"ping"}                       ← answered {"type":"pong"} without waking the object
hub    → {"type":"hello","v":1,"epoch":"…","ts":…}
hub    → {"type":"matches:update","topic":"list","epoch":"…","seq":42,"prev":38,"ts":…,"changed":{…},"removed":[]}
```

`seq` only rises, across all topics; a diff's `prev` is the seq it follows, so a
client can tell a missed diff from topics interleaving. `epoch` changes when the
object restarts. A topic polls every 2s while it keeps changing, then 10s and
30s once quiet, and stops when nothing subscribes. The `list` and `events` topics stay on 2s
while a match is in play: live, not on a break, and its score moved in the last 10 minutes. Each read has a 12s ceiling, body
included, and one alarm makes at most 40 upstream reads (the free plan's 50 subrequests);
the rest go first on the next one. After two failed reads in a row the hub sends
`{"type":"topic:stale","topic":…}`, and the client polls the API for that topic until
its next update, which is sent even when the body hasn't changed. The Origin header is checked
against `ALLOWED_ORIGINS` by hand, since WebSockets skip CORS.

Every topic is an upstream poll, so the hub limits who can start one
(`src/hubRules.ts`): a match's topic is accepted only for a match in the
current `/matches/live` list (anything else is ignored, and the page's own HTTP poll
carries on); 30 topics a socket, 400 in the hub; 100 sockets an address and 10,000 in
all, with sockets that never subscribed closed first when it is full; a message over
4 KB or more than 40 in ten seconds closes the socket.

A plain GET on `/live` is the long poll, for networks that block the socket (the site calls it
through `/api/worker/live`, so it needs the site secret like the data routes):

```text
GET /live?epoch=<epoch>&topics=list@42,match:14NE  ← the seq held for each topic; none = send everything
{"frames":[…]}                                        ← the frames above; empty after 25s with no change
```

It answers at once when a topic is newer than the seq held, otherwise when one changes. At most 300
held per address and 5,000 in all. A held request keeps the object awake, so quiet hours cost duration.

Cost: while anyone is connected, the hub wakes on an alarm about every 2s, which
is up to ~43k alarms a day, a row written each, and close to continuous Durable Object duration. A run sets the
next alarm once, as it ends (one held up past 3s sets it early as well), and runs start at least 2s apart, however often sockets swap topics. The hourly cron sets a lost one again
while sockets are subscribed. The total
fits the free plan's daily limits but not with much room; watch the Durable
Objects usage graph after deploying. `/matches/list` adds a call to the hub whenever a match shows a
break or stumps: about one every 20s in each Cloudflare location, plus one each time a score moves under it.

## Push alerts

`src/push/hub.ts`, a Durable Object (`PUSH_HUB`, SQLite), sends alerts to browsers with the site closed.

| Route | Does |
| --- | --- |
| `GET /push/key` | `{key}`, the public half of `VAPID_KEY`; 503 when it isn't set |
| `POST /push/subscribe` | `{endpoint, keys, wants}`, `wants` being moments (`start`, `wicket`, `result`, `team`, `fifty`, `hundred`) by `*` (any match), `t:<team>`, `s:<series>`, `m:<match>` or `p:<player>` (50s and 100s only): stores or replaces a browser's sign-up, and answers with the `wants` it kept: malformed keys, unknown moments and keys past 100 are left out, and with nothing left the sign-up is deleted. `{endpoint, keys, replaces}` swaps its address. 400 bad request, 410 address refused by its push service, 409 full (1,000), 429 or 503 try again later |
| `POST /push/unsubscribe` | `{endpoint}`: deletes it |

- **Stored per browser:** push address, its two keys, `wants` (as bits by key), sign-up time, and counts of
  failed sends and of today's changes. Only while the reader's switch is on. An address the push service calls gone
  (404/410), or refuses ten times running, is deleted.
- **Addresses:** only Google's, Mozilla's, Apple's and Microsoft's push hosts (`src/push/rules.ts`), since the hub
  posts to whatever it holds. A new one, or one swapped in by `replaces`, is sent "Alerts are on" first and stored only if that is accepted.
- **Limits:** 30 requests a minute and 100 sign-ups and 400 changes a day an address (kept under an HMAC of the address and the day, keyed with `VAPID_KEY`; deleted the next day, by the hourly cron or the next sign-up), 40
  changes a day a browser, 4,000 changes a day in all (~6 rows each), since
  the free plan's 100k rows written a day are shared with the live hub and the records builder.
- **Looking:** one alarm reads `/matches/live` every 30s while a wanted match is live and moving, 2 then 5 minutes
  once quiet, from 5 minutes before a start, and at most every 30 minutes otherwise. With no sign-ups it stops. A `*`
  makes every match wanted, and a `p:` every live one. For batters' 50s and 100s it reads `/match/scorecard` of a
  live match, or one finished under 15 minutes ago whose card is behind, once its runs have moved past the last card, at most 8 a look, longest
  since asked first; a milestone waits while `/mapping` fails, and goes unnamed for a batter it doesn't know.
- **Detecting** (`src/push/detect.ts`): against what the last look stored. A match met for the first time, and a
  first scorecard, are only learned. Wickets keep a high-water mark for each score slot, and team and batter runs keep
  the mark reached (0, 50 or 100), so a corrected score repeats nothing and a look writes nothing until one is passed; a result waits up
  to 3 minutes for its text; changes found after a long gap are dropped. Names are kept by team key, because the list
  puts the side batting first in `team1Key` once that is known.
- **Sending:** 40 a run, fewer after a look that read scorecards (50 subrequests on the free plan), a run a second until the queue is empty. The queue is marked
  before sending: a run cut short loses a few rather than sending twice. Those a busy push service turns away get four
  more tries, 30s to 4 minutes apart or as `Retry-After` asks. Push services hold a start 1h, a wicket 10m, a 50 or 100 30m,
  a result 12h for a device that is off.
- **Cost while a followed match is live:** up to ~2,900 alarms and ~6,000 rows written a day. How long each
  keeps the object awake isn't measured yet: check the Durable Objects usage graph.

Setting it up, once (the key pair never shows on screen):

```bash
node scripts/vapid.mjs | npx wrangler secret put VAPID_KEY
npm run deploy
```

**Don't run the first line again:** a new pair cuts off every browser until it next opens the site. To test locally,
put `VAPID_KEY=<output of the script>` in `.dev.vars`, and use a production build of the site (`next dev` has no
service worker).

## Year records builder

The upstream has no per-year records, so a Durable Object (`src/records/builder.ts`,
`RECORDS_BUILDER`, SQLite) builds them from every men's international scorecard, and T20's (T20Is with
every competition of official T20 status, as Cricinfo counts them) from those scorecards too.

| Route | TTL | Answers |
| --- | --- | --- |
| `/records/year` | 1d past years, 10m this year | `year`, `format` (-1 all, 1 ODI, 2 T20I, 3 Test, 20 T20), `type` (as `/records/top`), `page` 1–10 → `{batting}` or `{bowling}` in `/records/top`'s row shape, plus `notOuts`, `highScoreNotOut`, `innings`, `balls`, `runs`, `bestBowling`. 404 until the year is finished (held 60s). Years only: `type` 7 highest scores → `{innings}`, 8 best bowling → `{figures}`, a row an innings with `opponent`, `match`, `nth`, `format`, `date` |
| `/records/rivalry` | 1h | `a`, `b` — team keys → the two sides' meetings and their leading batters and bowlers, for Compare; with `p` (a player of `a`), that player's totals per format and figure in each match instead of the leaders |
| `/records/years` | 10m | `{years: {"-1": [...], "1": [...], "2": [...], "3": [...], "20": [...]}, building, allTime}` — the finished years per format, newest first; `allTime` `[20]` once T20's all-time lists are built |
| `/records/t20` | 1h | `type` (0–6 as `/records/top`), `page` → all-time T20 in `/records/year`'s shape. 404 until built |
| `/records/status` | 5m | progress: walk and upkeep per format, matches counted/waiting/stuck/no play, team checks, writes today, halt reason, last error |

How it works, one alarm every 5 minutes, 40 upstream calls at most (the free plan allows 50):

1. **List.** Walks each format's date-wise fixture list (`stats /fixture/getFixture`, `wise=1`,
   `tl [5, format, 7]`) from today back to the first page, newest first, re-reading the last
   page each tick because pages count back from today. The walk ends at an empty page once it is
   past the format's start (Tests Dec 1949, ODIs 1971, T20Is 2005), or after three empty pages at
   least 30 minutes apart once it has listed something; an empty page 0 (nothing scheduled) is
   passed over. In upkeep an empty page is a fault: the pass resumes there. A row becomes a match when it is
   finished (`status` 2), its `ft` is the format, and `fo` is `Test`/`ODI`/`T20I` or blank
   (blank on most rows before ~2010). Year = the year of the row's local `date`.
   T20's leagues are one more list, `tl [5, 2, 0]` (every level), stored as format 6: a row counts
   when `fo` is `T20` and its competition `st` has official T20 status (`T20_COMPETITIONS`: IPL,
   BBL, CPL, BPL, PSL, T20 Blast, SA20, ILT20, MLC, Super Smash, LPL, Syed Mushtaq Ali). Code 27
   mixes official domestic cups and A sides with warm-ups, legends and minor leagues: its rows count
   by series name (`OFFICIAL_SERIES`, names from `getHomeMapData` once per series, kept in `series`;
   a failed lookup or a 429 leaves the page for the next tick; a key the answers leave out three
   times an hour apart is stored blank; an answer that
   names nothing, not even the named series sent along with it, is an outage). The Indian state
   leagues are out. The list
   reaches back to the first T20s but is thin before ~2010; its walk reads 8 pages a tick.
   The Hundred is its own list, `tl [5, 5, 0]` (`st` 18; Sharjah Hundred is 27), from July 2021,
   stored as format 6 too. Schema v3 walked the leagues' list again for the code-27 rows it had skipped.
2. **Check the sides.** The men's international list also holds A sides, XIs, U19 and women's
   sides. A team counts when the upstream's own international records list any batting for it
   (`getFinalData` with `tf` = the team): 108 of 145 teams did, 2026-12. League sides aren't checked.
3. **Read cards.** `php /getSC4` per match, newest first; `src/records/card.ts` turns it into
   each player's match. Retired hurt is unbeaten, absent hurt is no innings, a bare key played
   but didn't bat, 0 balls on an old card is unknown (left out of strike rate), and in an ODI or
   T20I a third innings on is a super over and not counted. A card with both sides but no
   innings total is no play (abandoned); an empty body counts as that only after its retries,
   and any other body is an error. A failed card is tried again after 10m, 1h, 6h, then daily;
   after three tries it no longer holds its year back (`stuck` in status).
4. **Rebuild** each year/format a tick touched: top 100 per list, the all-formats year (internationals
   only) and T20's year (formats 2 and 6). T20's all-time lists (stored as year 0) are ranked from
   every T20 match once the three lists have been walked and no card waits, then hourly at most.
   Highest scores and best bowling aren't stored: they are ranked from the year's matches when
   asked. A match keeps each player's best innings and totals, so a Test's other innings is the
   difference; `balls`, `fours` and `sixes` are null there. `date` is the start in UTC+5 (local
   date from New Zealand to England; a night game in the Americas can read a day late).

Rows read are a daily allowance too (5M, account-wide). What requests read (the years, each pair's
meetings) is held in memory until the next run, or until the object sleeps, and is tallied: past 1.5M a
UTC day (`READS_PER_DAY`) requests get a 502 and the live scores keep the rest.

A year is finished for a format when the walk has passed its 1 January and none of its matches
is still waiting. After the walk, an hourly upkeep per format reads back from today until it is a
week behind the newest result it had already listed, over as many ticks as that takes, so a gap
of any length (an outage, a halt) is caught up.

Each match keeps its list row's result sentence (`/rivalry`, for Compare's Teams mode). A store
from before that column reads every list once more from today to its end, 4 pages a format a
tick; until it is done `/rivalry` says `results: false` and the site hides the wins. Three empty
pages in a row, 30 min apart, end it early; a page with rows resets that count.

Limits it keeps to: a full build is ~570 pages, ~145 team checks and ~10.6k cards: about a day and a half (28 cards a tick while the walk runs, 40 after).
T20's leagues add ~820 pages and ~10k cards (~950 a year now), two to three days under the league allowance.
Rows written are the tightest free-plan limit (100k a day, account-wide, and every LiveHub
alarm is one), so the builder counts its own and stops for the UTC day at 40k. It is idle
between alarms with nothing open, so it isn't billed for duration then.

**Stops for good** on a challenge (see "Read this first"): a 401/403, Cloudflare's
`cf-mitigated` header, or a web page in a 200 where JSON should be. Calls not yet started in
that tick are dropped, and no new alarm is set. To start again after checking, bump
`BUILDER_EPOCH` and deploy. An HTML 5xx is an outage and is retried; a 429 pauses it for an
hour. An alarm never throws (a thrown alarm is retried by the runtime within seconds); the
hourly cron (`[triggers]` in `wrangler.toml`) restarts the schedule if it was lost.

Checked 2026-12-22 against published figures: 2024 Tests, Root 1,556 runs in 17, Jaiswal 1,478,
Bumrah 71 wickets in 13.

## Adding an endpoint

Probe it first — the probe script talks to the upstream directly, so you can
find the right base and payload without redeploying:

```bash
./scripts/probe.sh php /getLiveMatches
./scripts/probe.sh oc /ranking/rankingFront '{"category":0,"gender":0,"play":0}'
```

Decoding the errors:

| Response | Means |
|---|---|
| `Invalid Host header` | wrong base — try another one |
| `Not a valid Request` | right base, missing or malformed payload |
| `<field> missing from request` | add that field to the body |
| `Request Payload Error!` | field present, wrong type — they use **numeric** enums, not strings |

That last one costs the most time. `{"category":"test"}` fails;
`{"category":0}` works.

**But numeric enums are not universal** — `/ranking/getRanking` wants strings, and
assuming otherwise is what kept it unwired for so long. If a field-name or
payload-type guess stops making progress, stop guessing and read the call site in
The upstream's bundle; see [Player rankings](#player-rankings) for how.

Once it responds, add a row to `src/routes.ts`, a rename table for it in
`src/shapes/` (an unshaped route is passed through raw), and redeploy.

### Endpoints found but not yet wired up

Discovered in the upstream's bundle, payloads not yet worked out. All are POST on `oc`
unless noted:

```
/fixture/getIV4ForUpcomingMatch  /player/getPlayerMatches
/live/getMatchMetaData           /player/searchPlayerInningsEntities
/live/getPreLiveStats            /oc/getTopRecords (not what their stats page uses; see /records/top)
/getSV3  (php)
```

Confirmed **dead** — in the bundle, 404 on the live host. Do not spend time on
them again: `/series/getSeriesOverview`, `/series/getMatchesForSeriesID`,
`/team/getTeamOverview`, `/team/getMatchesForTeam`. The working versions of the
last two are on `teamInside`/`seriesInside`, which is the pattern: the upstream's
"inside" services are the ones a detail page actually calls.

`/player/getPlayerInfo` on `oc` is a dead end, and an expensive one: it answers
`{"err":"Not A Valid Request"}` to every payload rather than 404-ing, which reads
like a body you have not guessed yet. It is not — player profiles live on
**`stats`**, at `/player/getPlayerOverview`. See [Player profiles](#player-profiles).

## Caveats

**Not the upstream's own stream.** The upstream pushes live scores out of a Firebase Realtime
Database (`cricket-exchange.firebaseio.com`) using credentials embedded in their
JS bundle. Proxying their public HTTP endpoints is one thing; authenticating into
their Firebase project with keys lifted from their frontend is another, so this
Worker does not do it. The live hub's socket is ours: it polls the same REST
endpoints every 2s and pushes the changes, so it is only as fresh as they are.

**`/mapping` is a lookup, not a dump.** Nothing from `/matches/live` renders
without it — `"team1Key":"11"` is a team, `"venueKey":"BK"` a venue, `"seriesKey":"^1JK"` a series.
You send the keys you saw and get back only those, so an empty request returns
empty arrays (which is what made it look broken at first). Strip the leading
`^` before looking a key up; the upstream prefixes it on the match object but not in the
map. The frontend client in
[`frontend/lib/api`](../frontend/lib/api) caches resolved names for the
life of the process and only asks for keys it has not seen. The Worker does
the same per isolate ([`src/names.ts`](src/names.ts)): the edge cache keys the
whole key set, so without it one new key sent every key upstream again.

**`/match/commentary` has two undocumented behaviours the frontend relies on.** `inning` (0–3)
becomes the upstream's own filter (`firstInning`…`fourthInning`): that innings only, no editorial rows.
And a `lastDocId` that is not a feed id (we send `1`) returns the **whole** feed, oldest first,
instead of a page — one innings in one request (~125 KB T20, ~375 KB for 100 overs). Without
`inning` that is the whole match (~1 MB for four innings). A per-over filter (`inning`+`overNumber`)
exists in the upstream's bundle but is ignored by the API.

**The upstream's format is obfuscated.** It ships single-letter keys — `t1Sname`,
`wp`, `flb`, `dt_id`. The Worker renames the keys (see [Response shapes](#response-shapes));
decoding the values is still the caller's job — `frontend/lib/api` is that adapter.
