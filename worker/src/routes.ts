// Allowlist of the upstream endpoints this Worker exposes.
//
// Two things shape this file:
//
// 1. Most upstream endpoints are POST with a JSON body, which is awkward to cache
//    and awkward to call. Every route here presents a plain GET with query
//    params to the caller; the Worker translates to whatever the upstream
//    actually wants. So `/rankings?category=0&gender=0` on the Worker becomes
//    `POST /ranking/rankingFront {"category":0,"gender":0,"play":0}` upstream.
//
// 2. Params are declared, typed and bounded. A blind pass-through would make
//    this Worker an open relay into the upstream's API from any origin — the allowlist
//    plus `params` is what keeps it to the calls your app actually makes.
//
// Verify a new endpoint with ./scripts/probe.sh before adding it here.

import { isMapping } from './names';
import type { UpstreamName } from './upstreams';

interface IntSpec {
  type: 'int';
  /** Permitted values. Anything else is rejected with a 400. */
  enum?: readonly number[];
  /** Applied when the caller omits the param. */
  default?: number;
  /** Reject the request when absent and there is no default. */
  required?: boolean;
  /** Inclusive bounds, for params that are a range rather than a set. */
  min?: number;
  max?: number;
}

// A string goes upstream as sent, so it is always bounded: a set of values or a pattern
// the whole value must match. The union makes leaving both out a type error.
type StringSpec = {
  type: 'string';
  default?: string;
  required?: boolean;
} & ({ enum: readonly string[]; pattern?: undefined } | { pattern: RegExp; enum?: undefined });

/** Accepts a comma-separated string and sends a JSON array upstream. */
interface ListSpec {
  type: 'list';
  /** Each key must match; one that doesn't is dropped, like an unknown param. */
  pattern: RegExp;
  /** Cap on how many keys one call may resolve. */
  maxItems?: number;
}

export type ParamSpec = IntSpec | StringSpec | ListSpec;

/** The upstream's f_keys: match, series, team, player, venue and umpire ids. */
export const KEY = /^[A-Za-z0-9]{1,12}$/;
// Feed ids are epoch milliseconds; "1" asks for a whole innings.
const FEED_CURSOR = /^\d{0,16}$/;
const PAGE = /^[1-9]\d?$/;

// Under a ball's time: a page opened on an older score reads as wrong, not as slow.
const LIVE_MAX_STALE = 15;
const liveMaxStale = () => LIVE_MAX_STALE;

export interface RouteDef {
  /** Path on this Worker. */
  match: string;
  /** Which host in UPSTREAMS serves it. */
  base: UpstreamName;
  /** Path appended to the upstream base. */
  path: string;
  /** How the upstream wants to be called. */
  method: 'GET' | 'POST';
  /** Edge cache lifetime in seconds. */
  ttl: number;
  /** Past this age a cached copy is not served until the upstream has had a moment to answer. */
  maxStale?: (params: Record<string, ParamValue>) => number | undefined;
  /** Query params accepted from the caller, in upstream's own vocabulary. */
  params?: Record<string, ParamSpec>;
  /** Constant fields merged into the POST body alongside the params. */
  bodyDefaults?: Record<string, unknown>;
  /**
   * Reshape the validated params into the body upstream wants, for endpoints
   * whose payload is not flat. Return value is merged over `bodyDefaults`; the
   * cache key is still derived from the params, not from this.
   */
  buildBody?: (params: Record<string, ParamValue>) => Record<string, unknown>;
  /** Extra request headers upstream requires. */
  headers?: Record<string, string>;
  /** One-line note surfaced by /health. */
  note?: string;
  /** True for a 200 whose body is an error (GraphQL reports failures in the body), so it is never cached. */
  failed?: (body: unknown) => boolean;
}

// Fixed here so callers can't send their own GraphQL. Records types: 0 runs, 1 wickets, 2 fifties,
// 3 sixes, 4 fours, 6 hundreds (5, strike rate, fails upstream with an SQL error). Formats: -1 all,
// 1 ODI, 2 T20I, 3 Test. `stid: 1, is_t: 0, sea: "-1"` is internationals across all seasons.
// `tf` is a team key, "-1" for all. Bowling `inns` and `t` are left out: checked against known careers, both are wrong.
const RECORDS_QUERY =
  'query getFinalData($type: Int, $page: Int, $format: Int, $team: String) { getFinalData(ty: $type, sea: "-1", stid: 1, is_t: 0, ' +
  'v: "-1", tf: $team, gst: 1, gnvt: 1, gfs: 1, page: $page, f: $format) { ' +
  'Bt { runs fk inns mat hs avg sr h ft f s tm } Bl { w fk mat avg sr er f tm } } }';

// `{data: null}` or a null `getFinalData` without `errors` is a failure too, not an empty list.
const graphqlFailed = (body: unknown): boolean => {
  if (typeof body !== 'object' || body === null || 'errors' in body) return true;
  const result = (body as { data?: { getFinalData?: unknown } | null }).data?.getFinalData;
  return typeof result !== 'object' || result === null;
};

const RECORDS_ROUTE = {
  base: 'graphql',
  path: '/graphql',
  method: 'POST',
  // Changes only when a match finishes.
  ttl: 3600,
  buildBody: (p) => ({
    operationName: 'getFinalData',
    query: RECORDS_QUERY,
    variables: { type: p.type, format: p.format, page: p.page, team: p.team ?? '-1' },
  }),
  failed: graphqlFailed,
} satisfies Partial<RouteDef>;
const RECORDS_PARAMS = {
  type: { type: 'int', enum: [0, 1, 2, 3, 4, 6], default: 0 },
  format: { type: 'int', enum: [-1, 1, 2, 3], default: -1 },
  page: { type: 'int', default: 1, min: 1, max: 10 },
} satisfies RouteDef['params'];

const INNING_FILTERS = ['firstInning', 'secondInning', 'thirdInning', 'fourthInning'];

export const ROUTES: RouteDef[] = [
  {
    // The whole live/upcoming/recent match list in one payload. The upstream's keys are
    // single letters; src/shapes/matches.ts renames them (see README › Response shapes).
    match: '/matches/live',
    base: 'php',
    path: '/getLiveMatches',
    method: 'GET',
    // 2s, matched to the live hub's fast cadence (src/live.ts), so a page that opens on
    // this route starts no further behind than one the hub is feeding.
    ttl: 2,
    maxStale: liveMaxStale,
    note: 'All matches, keyed by match id',
  },
  {
    // Team rankings for the homepage widget. Numeric enums, not strings:
    // category 0=test 1=odi 2=t20, gender 0=men 1=women, play 0=team.
    match: '/rankings',
    base: 'oc',
    path: '/ranking/rankingFront',
    method: 'POST',
    ttl: 3600,
    params: {
      category: { type: 'int', enum: [0, 1, 2], default: 0 },
      gender: { type: 'int', enum: [0, 1], default: 0 },
      play: { type: 'int', enum: [0, 1, 2], default: 0 },
    },
    note: 'category 0=test 1=odi 2=t20; gender 0=men 1=women',
  },
  {
    // Resolves the opaque keys the other payloads are built from — `"b":"11"`
    // is a team, `"v":"BK"` a venue, `"q":"1JK"` a series. Nothing from
    // /matches/live is renderable without this.
    //
    // It is a lookup by key, not a dump: you send the keys you saw and get back
    // only those. An empty request returns empty arrays, which is what made
    // this look broken before. The upstream also gates it behind a `type` header.
    match: '/mapping',
    base: 'oc',
    path: '/mapping/getHomeMapData',
    method: 'POST',
    ttl: 21600,
    params: {
      t: { type: 'list', pattern: KEY, maxItems: 200 }, // teams
      v: { type: 'list', pattern: KEY, maxItems: 200 }, // venues
      s: { type: 'list', pattern: KEY, maxItems: 200 }, // series
      p: { type: 'list', pattern: KEY, maxItems: 200 }, // players
      u: { type: 'list', pattern: KEY, maxItems: 200 }, // umpires
    },
    bodyDefaults: { lc: 'en' },
    headers: { type: 'home' },
    failed: (body) => !isMapping(body),
    note: 'Key lookup: /mapping?t=11,70&v=BK&s=1JK — comma-separated f_keys',
  },
  {
    // Per-innings scorecard, keyed by match. Response is two objects ("0", "1")
    // of packed strings — see frontend/lib/api for the decode.
    match: '/match/scorecard',
    base: 'php',
    path: '/getSC4',
    method: 'GET',
    ttl: 5,
    maxStale: liveMaxStale,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    note: 'Batting + bowling + partnerships + extras per innings, packed dot-delimited',
  },
  {
    // Pre-match info, keyed by match: squads, who is captain and who keeps, the
    // broadcasters, the weather and the head-to-head. This is what the upstream's own
    // "Match info" tab is built from, and it is the only endpoint that names an
    // XI before a ball is bowled — /match/scorecard holds an empty slot until
    // the innings starts.
    //
    // Squads arrive in `tb` as two dot-packed lists, one per side, separated by
    // "/" in the order `t` gives ("S-U"); `x` is captain/keeper for each side in
    // turn. See frontend/lib/api for the decode.
    match: '/match/info',
    base: 'php',
    path: '/getIV4',
    method: 'GET',
    // Squads are announced, not scored: they move once or twice before the toss
    // and never after it, so this is cached far longer than the live routes.
    ttl: 300,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    note: 'Pre-match info: squads, captain/keeper, broadcast, weather',
  },
  {
    // Ball-by-ball. Unlike the rest of the upstream's live data this one is plain text
    // over HTTP — `c1` is the headline, `c2` the description — so it needs no
    // decoding and no Firebase.
    //
    // Returns only the most recent ~10 events per call. `lastDocId` is the
    // cursor: pass the `id` (epoch ms) of the last entry you received and the
    // next page comes back older-still. Omit it for the live tail.
    //
    // Exposed because ~10 events is under two overs once over-summaries and
    // milestone markers are counted out, and the header's recent-balls strip
    // needs three overs of actual deliveries.
    match: '/match/commentary',
    base: 'oc',
    path: '/commentary/getBallFeeds',
    method: 'POST',
    ttl: 5,
    // A page further back never changes; "1" is the whole innings, live end included.
    maxStale: (p) => (Number(p.lastDocId) > 1 ? undefined : LIVE_MAX_STALE),
    params: {
      matchKey: { type: 'string', required: true, pattern: KEY },
      lastDocId: { type: 'string', default: '', pattern: FEED_CURSOR },
      // One innings only (0-based) — the upstream's own commentary filter, which also drops the editorial rows.
      inning: { type: 'int', min: 0, max: 3 },
    },
    buildBody: (p) => ({
      matchKey: p.matchKey,
      lastDocId: p.lastDocId,
      filters: p.inning === undefined ? {} : { [INNING_FILTERS[p.inning as number]]: true },
    }),
    note: 'Latest ~10 balls; lastDocId=<id of last entry> pages backwards',
  },
  {
    // Player rankings — one list per format/gender/discipline.
    //
    // Unlike the team-rankings endpoint above, this one takes *string* params,
    // which is what made it look broken for so long: `category` selects player
    // vs team, and `play` is the discipline. Sending `category=batting` (the
    // obvious reading) gets you "category.toLowerCase is not a function" or a
    // silent empty body. The names below come from the upstream's own rankings chunk,
    // where the request object is built as
    // `{category, gender, type, play, page}`.
    //
    // The response is keyed, not named: `pf` is a player f_key, `tf` a team's,
    // `r` the rating, `pos` the position and `pr` the previous position (which
    // is how their UI draws the up/down arrow). Resolve pf/tf through /mapping.
    match: '/rankings/players',
    base: 'oc',
    path: '/ranking/getRanking',
    method: 'POST',
    // Ratings change when a series ends, so an hour of edge cache is generous
    // and collapses the frontend's fan-out across all fifteen lists.
    ttl: 3600,
    params: {
      category: { type: 'string', enum: ['player', 'team'], default: 'player' },
      gender: { type: 'string', enum: ['men', 'women'], default: 'men' },
      type: { type: 'string', enum: ['test', 'odi', 't20'], default: 'test' },
      play: { type: 'string', enum: ['batting', 'bowling', 'allrounder', 'team'], default: 'batting' },
      page: { type: 'string', default: '1', pattern: PAGE },
    },
    note: 'ICC player rankings; type=test|odi|t20, play=batting|bowling|allrounder',
  },
  {
    // The full schedule — past results and upcoming matches — from the upstream's own
    // fixtures page. Lives on `stats`, not `oc`: their bundle builds it from
    // `baseNewUrl`, which is why probing `oc` for it only ever 404s.
    //
    // Upstream body is `{tl,type,page,wise,lang,formatType}`. `tl` is a
    // three-slot filter array, and the three ints in it are ids from the upstream's own
    // dropdowns — gender, format, level, in that order. `type` and `formatType`
    // are inert on the wire (their UI uses them for labels, not filtering), so
    // they are pinned in bodyDefaults rather than exposed.
    //
    // Pagination, verified against the live endpoint:
    //   wise=1  date-wise. Flat array, 20 matches per page, ~2-3 days' worth.
    //           page 0 starts today; page grows forward and goes NEGATIVE for
    //           results already played (-1 is the days before today). This is
    //           the only mode where page does anything useful.
    //   wise=2  series-wise. Object keyed by month ("August 2026"); page steps
    //           a month or two at a time, negative for past.
    //   wise=3  team-wise. Object keyed by team id, ~1900 keys, and it IGNORES
    //           page entirely — one call is the whole set.
    // Slots out of range 400 upstream, so they are enum-bounded here.
    match: '/fixtures',
    base: 'stats',
    path: '/fixture/getFixture',
    method: 'POST',
    // A schedule, not a scoreboard: rows only move when a match finishes, and
    // finished-match detail belongs to /matches/live and /match/scorecard.
    ttl: 300,
    params: {
      wise: { type: 'string', enum: ['1', '2', '3'], default: '1' },
      // Bounded rather than open: at 20 matches a page this already reaches
      // roughly four months either side of today, and an unbounded page number
      // is an unbounded number of cache entries.
      page: { type: 'int', default: 0, min: -60, max: 60 },
      gender: { type: 'int', enum: [0, 5, 6], default: 0 }, // 0=all 5=men 6=women
      format: { type: 'int', enum: [0, 1, 2, 3, 4, 5], default: 0 }, // 1=odi 2=t20 3=test 4=t10 5=100b
      level: { type: 'int', enum: [0, 7, 8], default: 0 }, // 0=all 7=international 8=domestic
    },
    bodyDefaults: { type: '0', lang: 'en', formatType: '' },
    buildBody: (p) => ({
      tl: [p.gender, p.format, p.level],
      page: p.page,
      wise: p.wise,
    }),
    note: 'Schedule; wise 1=date 2=series 3=team, page 0=today and negative=past (wise=1,2 only)',
  },
  {
    // Every match in one series — the whole competition, not the live window.
    //
    // This is what /matches/live cannot answer. That feed is a rolling window of
    // what is on now, next and just gone, so a series rolled up from it reports
    // "2 matches, 12–14 August" for a tournament that actually runs 34 matches
    // across a month. This endpoint returns the lot: every match keyed by date,
    // with the match f_key (`mf`), both team keys (`t1f`/`t2f`), venue (`vf`),
    // match number (`mn`), start time (`t`, epoch ms), status (`s`: 0 upcoming,
    // 1 live, 2 finished) and result text (`r`) once played.
    //
    // The body param is `fkey`, which is worth recording because nothing else
    // works: `seriesId`, `seriesKey`, `sf`, `series_fkey` and friends all come
    // back "Not a valid Request", and `id` reaches the SQL layer and errors
    // there. It takes a series f_key ("2AW"), the same one /mapping resolves.
    match: '/series/matches',
    base: 'oc',
    path: '/seriesInside/getMatchForSeriesID',
    method: 'POST',
    // A schedule, like /fixtures: rows only move when a match finishes, and the
    // live detail of a match in progress comes from /matches/live instead.
    ttl: 300,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ fkey: p.key }),
    note: 'All matches in a series, grouped by date: /series/matches?key=2AW',
  },
  {
    // The standings — the one thing a league page could not show. Same family as
    // /series/matches (`seriesInside`, body key `fkey`, a series f_key), and it
    // answered on the first probe once the family was known.
    //
    // Unlike everything else here the response is *named*, not single-lettered:
    // `P` `W` `L` `NR` `Pts` `NRR` are the upstream's own column headings, sent as
    // strings even where they are numbers. It is an ARRAY of groups, not a table:
    // a league sends one entry, a World Cup group stage one per group, each with
    // its own `g_name` and `pt_info` rows. Treating it as a single table is what
    // would silently merge Group A and Group B into one standing.
    //
    // Fields worth naming, because the useful ones are not the obvious ones:
    //   rank        the upstream's own ordering, which is NOT the array order
    //   rf          last five results, oldest first — ["W","L","W","W","W"]
    //   qualified   through to the knockouts; `eliminated` is the other end
    //   is_winner   lifted the trophy
    //   cuprate     the upstream's qualification-chance figure; "--" when it has none
    //   team_fkey   resolves through /mapping like every other team key
    match: '/series/table',
    base: 'oc',
    path: '/seriesInside/getPTableForSeriesID',
    method: 'POST',
    // A table only moves when a match finishes, and NRR moves with it — the same
    // cadence as the schedule it sits beside.
    ttl: 300,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ fkey: p.key }),
    note: 'Points table, one entry per group: /series/table?key=2E2',
  },
  {
    // Tournament leaders — the "who has the most runs" block a league page needs,
    // and the only endpoint here that answers it. Lives on `stats`, not `oc`:
    // The upstream's series service builds it from `baseNewUrl`, and every `oc`
    // `seriesInside/get*StatsForSeriesID` spelling 404s. Body key is `sf` (a
    // series f_key) — `fkey` reaches the payload validator and 400s with
    // "Request Payload Error!", which is how the name was found.
    //
    // The response is the upstream's whole series overview, `i1`–`i9`, and only `i4`
    // matters here: `i4.i` keyed by format id, each holding the leaders as
    // one-entry arrays — `mr` most runs, `mw` most wickets, `hs` highest score,
    // `bf` best figures, `ms`/`mf` sixes and fours, `bsr`/`bec` best strike rate
    // and economy, `md` most dots, `mfp` most fantasy points, plus `totals` for
    // the tournament's own fours and sixes. Players and teams are f_keys (`pf`,
    // `tf`) that resolve through /mapping like everywhere else.
    match: '/series/overview',
    base: 'stats',
    path: '/series/getSeriesOverview',
    method: 'POST',
    // Leaders and the tournament fours/sixes move by the ball while a match is on.
    ttl: 30,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ sf: p.key }),
    note: 'Series overview, tournament leaders only: /series/overview?key=2AW',
  },
  {
    // Squads for every side in a series. Note the upstream path: it is spelt
    // `getSqaudForSeriesID`, and the correctly-spelled version 404s. Their typo
    // is part of the contract.
    //
    // One entry per team per format (`ft`), each carrying the squad as player
    // f_keys rather than names — `pf` the squad, `c` the captain, `vc` the vice
    // captain, `f` the overseas players, `iw` the keeper. All of them resolve
    // through /mapping `p`.
    match: '/series/squads',
    base: 'oc',
    path: '/seriesInside/getSqaudForSeriesID',
    method: 'POST',
    // Squads are announced, not scored: they move once before a tournament and
    // then only for injuries.
    ttl: 3600,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ fkey: p.key }),
    note: 'Series squads by team, players as f_keys: /series/squads?key=2E2',
  },
  {
    // One team's fixtures, grouped by series f_key. `teamInside`, not `team`:
    // both /team/getTeamOverview and /team/getMatchesForTeam are in the upstream's
    // bundle and both 404 on the live host, which is a reminder that a name in
    // the bundle is not a live endpoint.
    //
    // Body key is `fkey` (a team f_key); `tf` — the name the mapping and
    // rankings responses use for the same key — comes back "Not A Valid
    // Request". Rows are the /series/matches shape plus `dt` ("2026/8/23").
    //
    // Scope is narrower than the name suggests: it returns the team's *scheduled*
    // matches, so a side between tournaments can legitimately answer with almost
    // nothing. Results come from /fixtures' negative pages instead.
    match: '/team/matches',
    base: 'oc',
    path: '/teamInside/getMatchForTeamID',
    method: 'POST',
    ttl: 300,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ fkey: p.key }),
    note: "One team's fixtures, grouped by series: /team/matches?key=2Y",
  },
  {
    // A player's whole profile in one payload — the thing that blocked player
    // pages for so long. Two reasons it looked unreachable:
    //
    //   1. It is on `stats`, not `oc`. The upstream's own service builds it from
    //      `newBaseUrl`, so every probe against `oc` 404s. `oc/player/getPlayerInfo`
    //      exists and answers "Not A Valid Request" to everything, which reads
    //      like a payload problem and is actually the wrong endpoint entirely.
    //   2. The body key is `pf` — the player f_key, the same one /mapping and
    //      /rankings/players speak. Not `fkey`, which every other keyed route here
    //      wants.
    //
    // Read out of the upstream's own lazy-loaded profile chunk, where the route resolver
    // calls `getPlayerOverview({pf: playerFkey})`.
    //
    // Response, all of it decoded in frontend/lib/api:
    //   a.bsi   basic info — name, dob, birthplace, height, bio HTML, bats/bowls
    //   a.sts   career stats, `bt` batting and `bl` bowling, one row per
    //           (st, ft) — competition and format — plus the debut for each
    //   b       ICC ranking positions
    //   c.btf   last ten batting innings; c.bof the last ten bowling ones
    //   d       teams under contract, h the competitions they have figures in
    match: '/player/overview',
    base: 'stats',
    path: '/player/getPlayerOverview',
    method: 'POST',
    // The recent form moves by the ball, and the page reads it on opening.
    ttl: 60,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
    },
    buildBody: (p) => ({ pf: p.key }),
    note: 'Player profile, career stats and recent form: /player/overview?key=1IG',
  },
  {
    // Every innings a player has had, grouped by series and then by format —
    // what the upstream's own player "Matches" tab pages through. Newest series first by
    // start date; page 0 holds six series and each later page three. `bb` is the
    // discipline (1 batting, 0 bowling), `ft` the format (0 all, 1 ODI, 2 T20,
    // 3 Test, 4 T10, 5 The Hundred). Same `stats` host and `pf` body as the overview.
    match: '/player/matches',
    base: 'stats',
    path: '/player/getPlayerMatches',
    method: 'POST',
    // Same cadence as the overview, so a series record and the form beside it agree.
    ttl: 60,
    params: {
      key: { type: 'string', required: true, pattern: KEY },
      ft: { type: 'int', enum: [0, 1, 2, 3, 4, 5], default: 0 },
      bb: { type: 'int', enum: [0, 1], default: 1 },
      page: { type: 'int', default: 0, min: 0, max: 60 },
    },
    buildBody: (p) => ({ pf: p.key, ft: p.ft, bb: p.bb, page: p.page }),
    note: "A player's innings by series: /player/matches?key=1IG&ft=3&bb=1&page=0",
  },
  {
    ...RECORDS_ROUTE,
    match: '/records/top',
    params: RECORDS_PARAMS,
    note: 'All-time international leaders: /records/top?type=1&format=3&page=1',
  },
  {
    // Its own route, not a param on /records/top: unknown params are dropped, so a Worker without
    // this would answer a team's list with everyone's.
    ...RECORDS_ROUTE,
    match: '/records/team',
    params: { ...RECORDS_PARAMS, team: { type: 'string', required: true, pattern: KEY } },
    note: "One team's all-time leaders: /records/team?team=U&type=0&format=3&page=1",
  },
];

export type ParamValue = string | number | string[];

/** Thrown for a param that fails its spec. Surfaces as a 400, not a 502. */
export class ParamError extends Error {}

export function matchRoute(pathname: string): RouteDef | null {
  const normalized = '/' + pathname.split('/').filter(Boolean).join('/');
  return ROUTES.find((r) => r.match === normalized) ?? null;
}

/**
 * Validate the caller's query string against `route.params`.
 *
 * Unknown params are dropped rather than rejected — a stray `utm_source` from
 * a browser referrer should not 400 the request, and dropping keeps the cache
 * key stable across callers that decorate their URLs.
 */
export function readParams(route: Pick<RouteDef, 'params'>, search: URLSearchParams): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};

  for (const [name, spec] of Object.entries(route.params ?? {})) {
    const raw = search.get(name);

    if (spec.type === 'list') {
      // Always sent, empty if unasked-for: the upstream expects every bucket in the body.
      const items = [...new Set((raw ?? '').split(',').map((s) => s.trim()).filter((s) => spec.pattern.test(s)))].sort();
      const cap = spec.maxItems ?? 100;
      if (items.length > cap) {
        throw new ParamError(`Param '${name}' accepts at most ${cap} keys, got ${items.length}`);
      }
      out[name] = items;
      continue;
    }

    if (raw === null) {
      if (spec.default !== undefined) out[name] = spec.default;
      else if (spec.required) throw new ParamError(`Missing required param '${name}'`);
      continue;
    }

    if (spec.type === 'int') {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw new ParamError(`Param '${name}' must be an integer`);
      if (spec.min !== undefined && n < spec.min) throw new ParamError(`Param '${name}' must be >= ${spec.min}`);
      if (spec.max !== undefined && n > spec.max) throw new ParamError(`Param '${name}' must be <= ${spec.max}`);
      if (spec.enum && !spec.enum.includes(n)) {
        throw new ParamError(`Param '${name}' must be one of ${spec.enum.join(', ')}`);
      }
      out[name] = n;
      continue;
    }

    if (spec.enum && !spec.enum.includes(raw)) {
      throw new ParamError(`Param '${name}' must be one of ${spec.enum.join(', ')}`);
    }
    if (spec.pattern && !spec.pattern.test(raw)) {
      throw new ParamError(`Param '${name}' has an invalid format`);
    }
    out[name] = raw;
  }

  return out;
}

/**
 * Canonical (key-sorted) rendering of the params, used both for the upstream
 * query string and for the cache key. Sorting is what makes `?a=1&b=2` and
 * `?b=2&a=1` a single cache entry instead of two.
 */
function canonicalQuery(params: Record<string, ParamValue>): string {
  const qs = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    const value = params[key];
    // List items were already deduped and sorted in readParams, so two callers
    // asking for the same keys in a different order share one cache entry.
    if (Array.isArray(value)) {
      if (value.length) qs.set(key, value.join(','));
    } else {
      qs.set(key, String(value));
    }
  }
  return qs.toString();
}

/** The upstream path and the query built from the params. */
export function upstreamTarget(
  route: RouteDef,
  params: Record<string, ParamValue>
): { path: string; query: string } {
  return { path: route.path, query: canonicalQuery(params) };
}
