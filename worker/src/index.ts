// Edge proxy in front of the upstream's internal APIs: allowlisted GET routes (routes.ts),
// an edge cache, CORS, and stale data rather than an error when the upstream hiccups.
// No bot-protection circumvention: if the upstream adds a challenge, stop (README).
// With WORKER_PROXY_SECRET set, data routes answer only the site (its proxy and its renders).
// The one thing it accepts is a sign-up for push alerts (src/push).

import { addressBucket } from './address';
import { HUB_EVENTS_URL, HUB_KICK_URL, HUB_LIST_URL, POLL_ADDRESS_HEADER } from './live';
import { feedEvents } from './match/events';
import { ViewDesk, briefOf, formatOf, readCard, storyInnings, storyOf, type Brief, type ViewReads } from './match/view';
import { decodeList, rowsOf } from './matches/decode';
import { nameRows, type ReadNames } from './matches/names';
import { BreakWatch, scoreSignature } from './matches/notes';
import { UPSTREAMS } from './upstreams';
import { fetchUpstream, readUpstreamJson, UPSTREAM_TIMEOUT_MS } from './upstream';
import { merge, remember, splitKnown, type Mapping } from './names';
import { SHAPE_VERSION } from './shape';
import { feedFromRows, isLatchProneStoppage, settleCard, type ApiFeedRow, type Match, type MatchFormat } from './shared';
import { SHAPES } from './shapes';
import { parseVapid } from './push/encrypt';
import { PUSH_ADDRESS_HEADER } from './push/hub';
import { MAX_BODY_BYTES } from './push/rules';
import {
  KEY,
  matchRoute,
  ParamError,
  readParams,
  upstreamTarget,
  type ParamSpec,
  type ParamValue,
  type RouteDef,
} from './routes';

export { LiveHub } from './live';
export { RecordsBuilder } from './records/builder';
export { PushHub } from './push/hub';

export interface Env {
  ALLOWED_ORIGINS: string;
  LIVE_HUB: DurableObjectNamespace;
  /** Builds the calendar-year records (src/records/builder.ts). */
  RECORDS_BUILDER: DurableObjectNamespace;
  /** Push alerts: sign-ups, and the sender (src/push/hub.ts). */
  PUSH_HUB: DurableObjectNamespace;
  /** Per-address ceiling on push sign-ups. */
  PUSH_LIMITER?: RateLimit;
  /** The push key pair (scripts/vapid.mjs, `wrangler secret put`). Without it the site offers no push alerts. */
  VAPID_KEY?: string;
  /** Per-address request ceiling (wrangler.toml `ratelimits`). Absent in a deploy without the binding. */
  RATE_LIMITER?: RateLimit;
  /** The same for answers the edge cache doesn't have, each a call to the upstream. */
  COLD_LIMITER?: RateLimit;
  /** And for those that cost most: whole innings read for the story, and the records store. */
  HEAVY_LIMITER?: RateLimit;
  /**
   * Shared with the site (`wrangler secret put`): proves a call came through it. When set, data
   * routes refuse anything without it, and the client-IP header is trusted only with it.
   */
  WORKER_PROXY_SECRET?: string;
}

const PROXY_SECRET_HEADER = 'x-pulse-proxy-secret';
const CLIENT_IP_HEADER = 'x-pulse-client-ip';

// How long past its TTL a cached body may still be served when upstream fails.
// Stale scores beat a broken page.
const STALE_GRACE_SECONDS = 300;

// Ceiling on one upstream run, body included; past the fetch timeout, under the frontend's 15s.
const RUN_DEADLINE_MS = UPSTREAM_TIMEOUT_MS + 2_000;

// How long a caller waits on the upstream before being handed a copy past its route's `maxStale`.
const FRESH_WAIT_MS = 3_000;

// An upstream 4xx is held this long, so asking again for a key it refuses doesn't reach it each time.
const REFUSAL_TTL_SECONDS = 60;
const REFUSAL_HEADER = 'x-worker-upstream-status';
const AGE_BASIS_HEADER = 'x-worker-age-basis';
const RETRY_AFTER_SECONDS = 10;

// Upstream calls open in this isolate, by cache key: requests arriving while an entry is
// missing or stale join the one call instead of each going upstream.
const inFlight = new Map<string, Promise<FetchOutcome>>();

/** What one upstream attempt produced: its body, as bytes so every joining caller can build its own Response. `status: 0` means the call never landed. */
type FetchOutcome = { ok: true; body: ArrayBuffer } | { ok: false; status: number };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env, url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    const bucket = rateBucket(request, env);
    if (bucket.limiter) {
      const { success } = await bucket.limiter.limit({ key: bucket.key });
      if (!success) return tooMany(cors);
    }
    const allow = (limiter?: RateLimit): Allow => async () =>
      !bucket.limiter || !limiter || (await limiter.limit({ key: bucket.key })).success;
    const cold = allow(env.COLD_LIMITER);
    const heavy = allow(env.HEAVY_LIMITER);
    // WebSockets skip CORS, so the origin allowlist is enforced here by hand.
    if (url.pathname === '/live') {
      const hub = env.LIVE_HUB.get(env.LIVE_HUB.idFromName('live'));
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return longPoll(request, env, hub, bucket.key, cors);
      }
      const origin = request.headers.get('Origin');
      // Browsers always send Origin on a socket; once locked to the site, a dial without one is a script.
      if (origin ? !originAllowed(origin, env, url) : Boolean(env.WORKER_PROXY_SECRET)) {
        return json({ error: 'Origin not allowed' }, 403, cors);
      }
      return hub.fetch(request);
    }

    if (url.pathname.startsWith('/push/')) return servePush(request, url, env, bucket.key, cors);

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'Method not allowed' }, 405, cors);
    }

    // Nothing here names a route or an upstream: both are in the source, not on the wire.
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ status: 'ok' }, 200, cors);
    }

    if (env.WORKER_PROXY_SECRET && !fromSite(request, env)) {
      return json({ error: 'Forbidden' }, 403, cors);
    }

    if (url.pathname === '/matches/list') return serveMatchList(env, cors, ctx);

    const part = MATCH_PARTS[url.pathname];
    if (part) return serveMatchPart(url, part, env, cors, ctx, part.heavy ? heavy : cold);

    const built = BUILT[url.pathname];
    if (built) return serveBuilt(url, built, env, cors, ctx, heavy);

    const route = matchRoute(url.pathname);
    if (!route) return json({ error: 'Not found' }, 404, cors);

    let params: Record<string, ParamValue>;
    try {
      params = readParams(route, url.searchParams);
    } catch (err) {
      if (err instanceof ParamError) return json({ error: err.message, path: url.pathname }, 400, cors);
      throw err;
    }

    return route.match === '/mapping'
      ? serveMapping(route, params, cors, ctx, cold)
      : serve(route, params, cors, ctx, cold);
  },

  // Hourly: one that stopped scheduling itself (an alarm lost to an outage) starts again.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(builder(env).fetch('https://records/kick').then(() => undefined));
    ctx.waitUntil(env.LIVE_HUB.get(env.LIVE_HUB.idFromName('live')).fetch(HUB_KICK_URL).then(() => undefined));
    // With alerts switched off, yesterday's address codes still have to go.
    ctx.waitUntil(pushHub(env).fetch(`https://push/${parseVapid(env.VAPID_KEY) ? 'kick' : 'tidy'}`).then(() => undefined));
  },
} satisfies ExportedHandler<Env>;

/** `/live` without an upgrade: the hub holds the request until something changes (src/live.ts). */
async function longPoll(request: Request, env: Env, hub: DurableObjectStub, address: string, cors: Headers): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405, cors);
  if (env.WORKER_PROXY_SECRET && !fromSite(request, env)) return json({ error: 'Forbidden' }, 403, cors);
  try {
    const res = await hub.fetch(request.url, { headers: { [POLL_ADDRESS_HEADER]: address } });
    const headers = new Headers(cors);
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', 'no-store');
    const retry = res.headers.get('Retry-After');
    if (retry) headers.set('Retry-After', retry);
    return new Response(res.body, { status: res.status, headers });
  } catch (err) {
    console.warn('live hub unreachable', String(err));
    return json({ error: 'Live updates unavailable' }, 502, cors);
  }
}

const builder = (env: Env) => env.RECORDS_BUILDER.get(env.RECORDS_BUILDER.idFromName('records'));

const pushHub = (env: Env) => env.PUSH_HUB.get(env.PUSH_HUB.idFromName('push'));

/** `/push/key` says whether alerts can be had; the two POSTs go on to the hub. */
async function servePush(request: Request, url: URL, env: Env, address: string, cors: Headers): Promise<Response> {
  if (env.WORKER_PROXY_SECRET && !fromSite(request, env)) return json({ error: 'Forbidden' }, 403, cors);
  const keys = parseVapid(env.VAPID_KEY);
  if (!keys) return json({ error: 'Push alerts unavailable' }, 503, cors);
  if (url.pathname === '/push/key' && request.method === 'GET') return json({ key: keys.publicKey }, 200, cors);
  if (url.pathname !== '/push/subscribe' && url.pathname !== '/push/unsubscribe') return json({ error: 'Not found' }, 404, cors);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors);
  // A JSON type can't be sent from another site's page without asking first.
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) return json({ error: 'JSON only' }, 415, cors);
  if (env.PUSH_LIMITER && !(await env.PUSH_LIMITER.limit({ key: address })).success) {
    cors.set('Retry-After', '60');
    return json({ error: 'Too many requests' }, 429, cors);
  }
  const body = await readBody(request, MAX_BODY_BYTES);
  if (body === null) return json({ error: 'Too large' }, 413, cors);
  try {
    const res = await pushHub(env).fetch(`https://push${url.pathname.slice('/push'.length)}`, { method: 'POST', body, headers: { [PUSH_ADDRESS_HEADER]: address } });
    return res.status === 204 ? json({ ok: true }, 200, cors) : json(await res.json(), res.status, cors);
  } catch (err) {
    console.warn('push hub unreachable', String(err));
    return json({ error: 'Push alerts unavailable' }, 502, cors);
  }
}

/** The body as text, or null once it runs past `max`: a sender can leave out its length, or lie about it. */
async function readBody(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get('Content-Length') ?? 0) > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

const NOT_BUILT_HEADER = 'x-records-not-built';
const NOT_BUILT_TTL_SECONDS = 60;

/** Routes the records builder answers from its own store rather than the upstream. */
const BUILT: Record<string, { params: Record<string, ParamSpec>; ttl: (p: Record<string, ParamValue>) => number }> = {
  '/records/year': {
    params: {
      year: { type: 'int', required: true, min: 1877, max: 2100 },
      format: { type: 'int', enum: [-1, 1, 2, 3, 20], default: -1 },
      type: { type: 'int', enum: [0, 1, 2, 3, 4, 6, 7, 8], default: 0 },
      page: { type: 'int', default: 1, min: 1, max: 10 },
    },
    // A finished year only changes when a late card lands; the current one changes daily.
    ttl: (p) => (Number(p.year) < new Date().getUTCFullYear() ? 86_400 : 600),
  },
  '/records/years': { params: {}, ttl: () => 600 },
  // All-time T20 (T20Is with the leagues): ranked here, as the upstream has no list across competitions.
  '/records/t20': {
    params: {
      type: { type: 'int', enum: [0, 1, 2, 3, 4, 6], default: 0 },
      page: { type: 'int', default: 1, min: 1, max: 10 },
    },
    ttl: () => 3600,
  },
  '/records/rivalry': {
    params: {
      a: { type: 'string', required: true, pattern: KEY },
      b: { type: 'string', required: true, pattern: KEY },
      p: { type: 'string', pattern: KEY },
    },
    ttl: () => 3600,
  },
  '/records/status': { params: {}, ttl: () => 300 },
};

async function serveBuilt(
  url: URL,
  spec: (typeof BUILT)[string],
  env: Env,
  cors: Headers,
  ctx: ExecutionContext,
  allow: Allow
): Promise<Response> {
  let params: Record<string, ParamValue>;
  try {
    params = readParams(spec, url.searchParams);
  } catch (err) {
    if (err instanceof ParamError) return json({ error: err.message, path: url.pathname }, 400, cors);
    throw err;
  }
  const query = new URLSearchParams(Object.entries(params).sort().map(([k, v]) => [k, String(v)]));
  const path = url.pathname.slice('/records'.length);
  const cacheKey = new Request(`https://records.builder${path}?${query}`, { method: 'GET' });
  const ttl = spec.ttl(params);

  const cached = await caches.default.match(cacheKey);
  if (cached?.headers.has(NOT_BUILT_HEADER)) return json({ error: 'Not found' }, 404, cors);
  if (cached) return withHeaders(cached, cors, 'HIT', ttl);
  if (!(await allow())) return tooMany(cors);

  let res: Response;
  try {
    res = await builder(env).fetch(cacheKey.url);
  } catch (err) {
    console.warn('records builder unreachable', String(err));
    return json({ error: 'Records unavailable' }, 502, cors);
  }
  if (res.status === 404) {
    // Held briefly: during the build every unfinished year is a 404, and each miss wakes the builder.
    const marker = new Response(null, { headers: { [NOT_BUILT_HEADER]: '1', 'Cache-Control': `public, max-age=${NOT_BUILT_TTL_SECONDS}` } });
    ctx.waitUntil(caches.default.put(cacheKey, marker));
    return json({ error: 'Not found' }, 404, cors);
  }
  if (!res.ok) return json({ error: 'Records unavailable' }, 502, cors);

  const body = await res.arrayBuffer();
  const headers = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` });
  ctx.waitUntil(caches.default.put(cacheKey, new Response(body, { headers })));
  return withHeaders(new Response(body, { headers }), cors, 'MISS', ttl);
}

/**
 * What a request is counted against. Browsers reach the Worker through the site's rewrite and
 * server renders call it from the site's functions, so without the secret every reader shares
 * the site's address.
 */
function rateBucket(request: Request, env: Env): { limiter?: RateLimit; key: string } {
  const direct = { limiter: env.RATE_LIMITER, key: addressBucket(request.headers.get('CF-Connecting-IP')) };
  if (!fromSite(request, env)) return direct;
  const client = request.headers.get(CLIENT_IP_HEADER)?.trim();
  // The site's own render: one shared bucket would let anyone exhaust it with uncached pages.
  if (!client) return { key: 'server' };
  return { limiter: env.RATE_LIMITER, key: addressBucket(client) };
}

/** Counts one costly answer against whoever is asking; false once they are over their rate. */
type Allow = () => Promise<boolean>;

function tooMany(cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return json({ error: 'Too many requests' }, 429, headers);
}

function fromSite(request: Request, env: Env): boolean {
  const sent = request.headers.get(PROXY_SECRET_HEADER);
  return Boolean(env.WORKER_PROXY_SECRET && sent && sameSecret(sent, env.WORKER_PROXY_SECRET));
}

function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Where a route's body is cached: named by the upstream call, not the caller's URL, so every origin shares one entry. */
function cacheKeyOf(route: RouteDef, params: Record<string, ParamValue>): Request {
  // The Cache API only stores GET, so a POST upstream is keyed by a synthetic
  // GET URL carrying the canonical params.
  const { path, query } = upstreamTarget(route, params);
  const shaped = `shape=${SHAPE_VERSION}`;
  return new Request(`${UPSTREAMS[route.base]}${path}?${query ? `${query}&` : ''}${shaped}`, { method: 'GET' });
}

const ageOf = (cached: Response): number => (Date.now() - Number(cached.headers.get(AGE_BASIS_HEADER) ?? 0)) / 1000;

/** One upstream call through the edge cache. */
function serve(
  route: RouteDef,
  params: Record<string, ParamValue>,
  cors: Headers,
  ctx: ExecutionContext,
  allow?: Allow
): Promise<Response> {
  const cacheKey = cacheKeyOf(route, params);
  const read = (holdRefusal: boolean) => fetchAndStore(cacheKey, route, params, ctx, holdRefusal);
  return throughCache(cacheKey, { ttl: route.ttl, maxStale: route.maxStale?.(params) }, read, cors, ctx, allow);
}

/** Fresh hit, stale-while-refresh, or a miss. `read` must join callers that arrive together. */
async function throughCache(
  cacheKey: Request,
  { ttl, maxStale = Infinity }: { ttl: number; maxStale?: number },
  read: (holdRefusal: boolean) => Promise<FetchOutcome>,
  cors: Headers,
  ctx: ExecutionContext,
  allow?: Allow
): Promise<Response> {
  const cached = await caches.default.match(cacheKey);
  if (cached) {
    const refused = cached.headers.get(REFUSAL_HEADER);
    if (refused) return upstreamError(Number(refused), cors);

    const ageSeconds = ageOf(cached);
    if (ageSeconds < ttl) return withHeaders(cached, cors, 'HIT', ttl);

    // Past TTL: serve it now, refresh behind the request, so a cache expiry
    // never makes a user wait on the upstream round-trip. Single-flighted, so
    // the whole readership arriving inside one expired window costs one
    // upstream call rather than one each.
    // Over their rate, a reader gets the copy there is, or warming many keys would be a way round it.
    if (allow && !inFlight.has(cacheKey.url) && !(await allow())) return withHeaders(cached, cors, 'STALE', ttl);
    // A refusal here must not replace the body being served.
    const refresh = read(false);
    ctx.waitUntil(refresh);
    if (ageSeconds > maxStale) {
      const fresh = await within(refresh, FRESH_WAIT_MS);
      if (fresh?.ok) return withHeaders(responseFrom(fresh.body), cors, 'MISS', ttl);
    }
    return withHeaders(cached, cors, 'STALE', ttl);
  }

  // A cold miss is single-flighted too, and for the same reason: without it,
  // every reader arriving before the first body lands goes upstream
  // separately. Joining callers get the same outcome, upstream status included.
  if (allow && !(await allow())) return tooMany(cors);
  const outcome = await read(true);
  if (!outcome.ok) return upstreamError(outcome.status, cors);

  return withHeaders(responseFrom(outcome.body), cors, 'MISS', ttl);
}

const LIVE_ROUTE = matchRoute('/matches/live')!;
const MAPPING_ROUTE = matchRoute('/mapping')!;

/** The match list decoded (src/matches): what the site shows, by match id. */
function serveMatchList(env: Env, cors: Headers, ctx: ExecutionContext): Promise<Response> {
  const cacheKey = new Request(`https://matches.list/?shape=${SHAPE_VERSION}`, { method: 'GET' });
  const { ttl } = LIVE_ROUTE;
  const read = () =>
    settled(cacheKey, '/matches/list', async () => {
      const list = await buildMatchList(env, cors, ctx);
      return list.ok ? { ok: true, body: put(cacheKey, list.body, ttl, ctx) } : list;
    });
  return throughCache(cacheKey, { ttl, maxStale: LIVE_ROUTE.maxStale?.({}) }, read, cors, ctx);
}

async function buildMatchList(env: Env, cors: Headers, ctx: ExecutionContext): Promise<FetchOutcome> {
  const raw = await readFresh(LIVE_ROUTE, {}, ctx);
  if (!raw.ok) return raw;

  const { rows, names } = await nameRows(rowsOf(parseJson(raw.body)?.value), namesReader(cors, ctx));
  const now = Date.now();
  const list = decodeList(rows, names, now);
  const own = breaks.judge(list, now);
  const watched = list.some((m) => isLatchProneStoppage(m.note)) ? await hubJudged(list, env, ctx) : null;
  const byId: Record<string, Match> = Object.fromEntries((watched ?? own).map((m) => [m.id, m]));
  return { ok: true, body: encodeJson(byId) };
}

/** A route's body within its time, for building on: a copy past it would be stamped fresh again there, so it is read anew. */
async function readFresh(route: RouteDef, params: Record<string, ParamValue>, ctx: ExecutionContext): Promise<FetchOutcome> {
  const key = cacheKeyOf(route, params);
  const cached = await caches.default.match(key);
  const refused = cached?.headers.get(REFUSAL_HEADER);
  if (refused) return { ok: false, status: Number(refused) };
  return cached && ageOf(cached) < route.ttl
    ? { ok: true, body: await cached.arrayBuffer() }
    : fetchAndStore(key, route, params, ctx, !cached);
}

const namesReader =
  (cors: Headers, ctx: ExecutionContext): ReadNames =>
  async (keys) => {
    const res = await serve(MAPPING_ROUTE, keys, cors, ctx);
    if (!res.ok) throw new Error(`names ${res.status}`);
    return (await res.json()) as Partial<Mapping>;
  };

/** What building one match's answer has to work with. */
interface PartContext {
  match: Match | null;
  reads: ViewReads;
  env: Env;
  ctx: ExecutionContext;
}

interface MatchPart {
  params: Record<string, ParamSpec>;
  /** Whether it needs the match as the list has it. */
  listed: boolean;
  /** An unreadable list fails it, rather than standing for a match that has left the list. */
  strict?: boolean;
  heavy?: boolean;
  ttl?: number;
  build(params: Record<string, ParamValue>, part: PartContext): Promise<unknown>;
}

const MATCH_KEY: ParamSpec = { type: 'string', required: true, pattern: KEY };
// Only for a match that has left the list, which says nothing of its format.
const FORMAT: ParamSpec = { type: 'string', enum: ['TEST', 'ODI', 'T20', 'T10', 'HUNDRED'], default: 'T20' };
const PART_TTL = 5;
const EVENTS_TTL = 10;

const desk = new ViewDesk();

/** One match, decoded (src/match). */
const MATCH_PARTS: Record<string, MatchPart> = {
  '/match/card': {
    params: { key: MATCH_KEY, perOver: { type: 'int', min: 4, max: 10, default: 6 }, live: { type: 'int', enum: [0, 1], default: 0 } },
    listed: false,
    build: async (p, { reads }) =>
      readCard(await reads.card(String(p.key)), { ballsPerOver: Number(p.perOver), status: p.live === 1 ? 'LIVE' : undefined }, reads.names),
  },
  '/match/view': {
    params: { key: MATCH_KEY, format: FORMAT },
    listed: true,
    build: (p, { match, reads }) => desk.view(String(p.key), match, formatOf(p.format as MatchFormat), reads, Date.now()),
  },
  // What the hub's `events` topic, or a match's `balls` topic, carries: for tabs the live channel can't reach.
  '/match/events': {
    params: { key: { ...MATCH_KEY, required: false } },
    listed: true,
    // An empty answer would pass for all that had happened, and the next one's old balls for news.
    strict: true,
    ttl: EVENTS_TTL,
    build: async (p, { match, reads, env }) => {
      if (p.key === undefined) return { ts: Date.now(), events: await hubEvents(env) };
      const events = match?.status === 'LIVE' ? feedEvents(match, await reads.page(match.id)) : [];
      return { ts: Date.now(), events };
    },
  },
  // The innings read whole, for the graph and the key moments.
  '/match/story': {
    params: { key: MATCH_KEY, format: FORMAT },
    listed: true,
    heavy: true,
    build: async (p, { match, reads, ctx }) => {
      const key = String(p.key);
      const about = match ?? formatOf(p.format as MatchFormat);
      const card = await readCard(await reads.card(key), { ballsPerOver: about.ballsPerOver, status: match?.status }, reads.names);
      const innings = settleCard(card, match?.scorecard?.innings);
      const batted = innings.filter((i) => !i.notStarted);
      const briefs = await Promise.all(
        storyInnings(about, innings).map((n) => {
          const { runs, wickets, overs } = batted[n];
          return readBrief(key, n, `${runs}.${wickets}.${overs}`, n < batted.length - 1 || match?.status !== 'LIVE', ctx);
        })
      );
      const newestFirst = briefs.reverse();
      return storyOf(about, innings, {
        overs: newestFirst.flatMap((b) => b.overs),
        events: newestFirst.flatMap((b) => b.events),
        balls: newestFirst.flatMap((b) => b.balls),
      });
    },
  },
};

/** An upstream call that failed inside a build, with the status the caller is told. */
class ReadError extends Error {
  constructor(readonly status: number) {
    super(`upstream ${status}`);
  }
}

function serveMatchPart(
  url: URL,
  part: MatchPart,
  env: Env,
  cors: Headers,
  ctx: ExecutionContext,
  allow: Allow
): Promise<Response> | Response {
  let params: Record<string, ParamValue>;
  try {
    params = readParams(part, url.searchParams);
  } catch (err) {
    if (err instanceof ParamError) return json({ error: err.message, path: url.pathname }, 400, cors);
    throw err;
  }
  const query = new URLSearchParams(Object.entries(params).sort().map(([k, v]) => [k, String(v)]));
  const cacheKey = new Request(`https://match.parts${url.pathname}?${query}&shape=${SHAPE_VERSION}`, { method: 'GET' });
  const ttl = part.ttl ?? PART_TTL;
  const read = () =>
    settled(cacheKey, url.pathname, async () => {
      try {
        const match = part.listed && params.key !== undefined ? await listedMatch(String(params.key), Boolean(part.strict), env, cors, ctx) : null;
        const answer = await part.build(params, { match, reads: partReads(cors, ctx), env, ctx });
        return { ok: true, body: put(cacheKey, encodeJson(answer), ttl, ctx) };
      } catch (err) {
        if (err instanceof ReadError) return { ok: false, status: err.status };
        throw err;
      }
    });
  return throughCache(cacheKey, { ttl, maxStale: CARD_ROUTE.maxStale?.({}) }, read, cors, ctx, allow);
}

/** Null as well while the list can't be read: a card is worth showing without it. */
async function listedMatch(key: string, strict: boolean, env: Env, cors: Headers, ctx: ExecutionContext): Promise<Match | null> {
  const res = await serveMatchList(env, cors, ctx);
  if (!res.ok && strict) throw new ReadError(502);
  if (!res.ok) return null;
  const list = (await res.json()) as Record<string, Match>;
  return Object.hasOwn(list, key) ? list[key] : null;
}

const CARD_ROUTE = matchRoute('/match/scorecard')!;
const FEED_ROUTE = matchRoute('/match/commentary')!;

function partReads(cors: Headers, ctx: ExecutionContext): ViewReads {
  const body = async (route: RouteDef, query: Record<string, string>): Promise<unknown> => {
    const outcome = await readFresh(route, readParams(route, new URLSearchParams(query)), ctx);
    if (!outcome.ok) throw new ReadError(outcome.status);
    return parseJson(outcome.body)?.value;
  };
  return {
    card: (key) => body(CARD_ROUTE, { key }),
    page: async (key, before) => {
      const rows = await body(FEED_ROUTE, { matchKey: key, ...(before === undefined ? null : { lastDocId: String(before) }) });
      return Array.isArray(rows) ? (rows as ApiFeedRow[]) : [];
    },
    targets: (key, inning) =>
      kept(`https://match.parts/targets?key=${key}&inning=${inning}&shape=${SHAPE_VERSION}`, () => TARGETS_TTL_SECONDS, ctx, async () =>
        feedFromRows((await wholeInnings(key, inning)).filter((r) => r.type === 'tc')).events
      ),
    names: namesReader(cors, ctx),
  };
}

// A later revision comes in with the newest balls; this only bounds how old a new isolate's first answer is.
const TARGETS_TTL_SECONDS = 60;
const BRIEF_TTL_SECONDS = 10;
const FINISHED_BRIEF_TTL_SECONDS = 86_400;

/** One innings' feed for the story. Named by its score, so an innings played on in after a mistaken close is read again. */
function readBrief(key: string, inning: number, score: string, finished: boolean, ctx: ExecutionContext): Promise<Brief> {
  const name = `https://match.parts/brief?key=${key}&inning=${inning}&at=${score}&done=${finished ? 1 : 0}&shape=${SHAPE_VERSION}`;
  // The feed trails the card, so a finished innings is only held once its end is in.
  const ttl = (brief: Brief) =>
    finished && brief.events.some((e) => e.kind === 'INNINGS_END') ? FINISHED_BRIEF_TTL_SECONDS : BRIEF_TTL_SECONDS;
  return kept(name, ttl, ctx, async () => briefOf(await wholeInnings(key, inning)));
}

/** A whole innings of the feed, read for what is made of it and not kept itself: it can run to a megabyte. */
async function wholeInnings(key: string, inning: number): Promise<ApiFeedRow[]> {
  const raw = await readUpstreamJson(FEED_ROUTE, { matchKey: key, lastDocId: '1', inning });
  const rows = SHAPES[FEED_ROUTE.match]?.(raw) ?? raw;
  if (!Array.isArray(rows)) throw new ReadError(502);
  return rows as ApiFeedRow[];
}

/** `make`'s answer from the edge cache while it is within its time. */
async function kept<T>(name: string, ttl: (value: T) => number, ctx: ExecutionContext, make: () => Promise<T>): Promise<T> {
  const cacheKey = new Request(name, { method: 'GET' });
  const cached = await caches.default.match(cacheKey);
  const held = cached && (parseJson(await cached.arrayBuffer())?.value as T | undefined);
  if (cached && held !== undefined && ageOf(cached) < ttl(held)) return held;
  const value = await make();
  put(cacheKey, encodeJson(value), ttl(value), ctx);
  return value;
}

const encodeJson = (value: unknown): ArrayBuffer => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

/** This isolate's own watch, for when the hub can't be asked. */
const breaks = new BreakWatch();

// The hub counts calls against a daily allowance its alarms already use much of.
const JUDGED_TTL_SECONDS = 20;
// After the hub fails to answer, so a hub in trouble isn't asked on every build.
const HUB_REST_MS = 10_000;
let hubRestUntil = 0;

/** The hub's word on one break, and the label and score it was given for. */
interface Judged {
  label: string;
  score: string;
  note: Match['note'];
}

/**
 * The list with the hub's word on each break, since the hub is what has watched the scores under them.
 * It stands for a while, unless a break is new since or its score has moved. Null when the hub can't say.
 */
async function hubJudged(list: Match[], env: Env, ctx: ExecutionContext): Promise<Match[] | null> {
  const cacheKey = new Request(`https://matches.list/judged?shape=${SHAPE_VERSION}`, { method: 'GET' });
  const breaking = list.filter((m) => isLatchProneStoppage(m.note));

  const cached = await caches.default.match(cacheKey);
  if (cached && ageOf(cached) < JUDGED_TTL_SECONDS) {
    const kept = parseJson(await cached.arrayBuffer())?.value;
    const held = new Map<string, Judged>(Array.isArray(kept) ? kept : []);
    const stands = (m: Match) => held.get(m.id)?.label === m.note?.label && held.get(m.id)?.score === scoreSignature(m);
    if (breaking.every(stands)) return list.map((m) => (breaking.includes(m) ? { ...m, note: held.get(m.id)!.note } : m));
  }

  if (Date.now() < hubRestUntil) return null;
  const body = await within(hubList(env), FRESH_WAIT_MS);
  if (!body) hubRestUntil = Date.now() + HUB_REST_MS;
  const answer = body && (parseJson(body)?.value as Record<string, Match> | undefined);
  // A match the hub hasn't got yet leaves its break unjudged, so this isolate's own watch does it all.
  if (!answer || !breaking.every((m) => Object.hasOwn(answer, m.id))) return null;
  const judged = breaking.map((m): [string, Judged] => [m.id, { label: m.note!.label, score: scoreSignature(answer[m.id]), note: answer[m.id].note }]);
  put(cacheKey, encodeJson(judged), JUDGED_TTL_SECONDS, ctx);
  return list.map((m) => (breaking.includes(m) ? answer[m.id] : m));
}

async function hubEvents(env: Env): Promise<unknown> {
  const res = await env.LIVE_HUB.get(env.LIVE_HUB.idFromName('live')).fetch(HUB_EVENTS_URL);
  if (!res.ok) throw new ReadError(502);
  return res.json();
}

/** The hub's own copy of the list, or null when it can't give one. */
async function hubList(env: Env): Promise<ArrayBuffer | null> {
  try {
    const res = await env.LIVE_HUB.get(env.LIVE_HUB.idFromName('live')).fetch(HUB_LIST_URL);
    if (res.ok) return await res.arrayBuffer();
    await res.body?.cancel();
  } catch (err) {
    console.warn('live hub unreachable', String(err));
  }
  return null;
}

/** The promise's value, or null once `ms` have passed. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, late]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** /mapping with the names this isolate already holds answered from memory (see names.ts). */
async function serveMapping(
  route: RouteDef,
  params: Record<string, ParamValue>,
  cors: Headers,
  ctx: ExecutionContext,
  allow: Allow
): Promise<Response> {
  const { held, rest } = splitKnown(params);
  const shape = SHAPES[route.match] ?? ((v: unknown) => v);
  if (!rest) {
    const body = JSON.stringify(shape(held));
    return withHeaders(new Response(body, { headers: { 'Content-Type': 'application/json' } }), cors, 'MEMORY', route.ttl);
  }

  const res = await serve(route, rest, cors, ctx, allow);
  if (!res.ok) return res;

  const fetched = (await res.json().catch(() => null)) as Partial<Mapping> | null;
  // A page an older deploy cached.
  if (!fetched) return upstreamError(502, cors);
  const headers = new Headers(res.headers);
  headers.delete('Content-Length');
  remember(rest, fetched);
  return new Response(JSON.stringify(shape(merge(held, fetched))), { status: 200, headers });
}

/** A caller's own Response over a shared, already-read body. */
function responseFrom(body: ArrayBuffer): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/**
 * Fetch upstream and cache the result, once at a time per key. Held as bytes because joining
 * callers each need their own Response. Never rejects, so a failure frees the in-flight slot.
 */
function fetchAndStore(
  cacheKey: Request,
  route: RouteDef,
  params: Record<string, ParamValue>,
  ctx: ExecutionContext,
  holdRefusal: boolean
): Promise<FetchOutcome> {
  return settled(cacheKey, route.match, async () => {
    try {
      const fresh = await fetchUpstream(route, params);

      if (!fresh.ok) {
        // The upstream's own words go to the log, never to the caller.
        const detail = await fresh.text().catch(() => '');
        console.warn('upstream error', { route: route.match, status: fresh.status, detail: detail.slice(0, 300) });
        if (holdRefusal && isRefusal(fresh.status)) ctx.waitUntil(caches.default.put(cacheKey, refusal(fresh.status)));
        return { ok: false, status: fresh.status };
      }

      const raw = await fresh.arrayBuffer();
      const parsed = parseJson(raw);
      // A page instead of data (a block, a maintenance notice) must not be cached, nor served from the site's own address.
      if (!parsed || route.failed?.(parsed.value)) {
        console.warn('upstream error in body', { route: route.match, detail: new TextDecoder().decode(raw).slice(0, 300) });
        return { ok: false, status: 502 };
      }
      return { ok: true, body: store(cacheKey, raw, parsed.value, route, ctx) };
    } catch (err) {
      // status 0 is "never got a reply", which is a 502 rather than a passthrough.
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      const detail = timedOut ? `No reply within ${UPSTREAM_TIMEOUT_MS / 1000}s` : String(err);
      console.warn('upstream unreachable', { route: route.match, detail });
      return { ok: false, status: 0 };
    }
  });
}

/** Runs `work` once at a time per key, and always settles: a failure or an overrun is status 0. */
function settled(cacheKey: Request, name: string, work: () => Promise<FetchOutcome>): Promise<FetchOutcome> {
  const open = inFlight.get(cacheKey.url);
  if (open) return open;

  const working = work().catch((err): FetchOutcome => {
    console.warn('read failed', { route: name, detail: String(err) });
    return { ok: false, status: 0 };
  });

  // The fetch's own timeout doesn't bound every await after it (a body that never finishes
  // reading was seen on live matches, 2026-10-21), and a run that never settles keeps its key
  // in `inFlight`, so every later request for that key hangs too. This one always settles.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<FetchOutcome>((resolve) => {
    timer = setTimeout(() => {
      console.warn('upstream unsettled', { route: name });
      resolve({ ok: false, status: 0 });
    }, RUN_DEADLINE_MS);
  });
  const run = Promise.race([working, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    inFlight.delete(cacheKey.url);
  });

  inFlight.set(cacheKey.url, run);
  return run;
}

/**
 * Store a body under `cacheKey`, stamping the time it was fetched so TTL is
 * computed from our own clock rather than upstream's Cache-Control. The route's
 * shape is applied first, so the cache holds what callers are sent.
 */
function store(
  cacheKey: Request,
  raw: ArrayBuffer,
  parsed: unknown,
  route: RouteDef,
  ctx: ExecutionContext
): ArrayBuffer {
  // /mapping is shaped after its merge with the names held in memory (serveMapping).
  const body = route.match === '/mapping' ? raw : shapeBody(raw, parsed, SHAPES[route.match]);
  return put(cacheKey, body, route.ttl, ctx);
}

/** Caches a body for `ttl`, and past it for the stale-on-error path. */
function put(cacheKey: Request, body: ArrayBuffer, ttl: number, ctx: ExecutionContext): ArrayBuffer {
  const headers = new Headers({
    'Content-Type': 'application/json',
    [AGE_BASIS_HEADER]: String(Date.now()),
    'Cache-Control': `public, max-age=${ttl + STALE_GRACE_SECONDS}`,
  });

  ctx.waitUntil(caches.default.put(cacheKey, new Response(body, { status: 200, headers })));

  return body;
}

/** Boxed, because a body of `null` is JSON too. */
function parseJson(raw: ArrayBuffer): { value: unknown } | null {
  try {
    return { value: JSON.parse(new TextDecoder().decode(raw)) as unknown };
  } catch {
    return null;
  }
}

/** The body with its route's shape applied; one the shape can't read is passed on as sent. */
function shapeBody(raw: ArrayBuffer, parsed: unknown, shape: ((value: unknown) => unknown) | undefined): ArrayBuffer {
  if (!shape) return raw;
  try {
    return new TextEncoder().encode(JSON.stringify(shape(parsed))).buffer as ArrayBuffer;
  } catch {
    return raw;
  }
}

function withHeaders(response: Response, cors: Headers, status: string, ttl: number): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of cors) headers.set(k, v);
  // Whatever an older deploy cached.
  headers.set('Content-Type', 'application/json');
  headers.set('X-Worker-Cache', status);
  headers.delete(AGE_BASIS_HEADER);
  headers.set('Cache-Control', `public, max-age=${Math.min(ttl, 30)}`);
  return new Response(response.body, { status: 200, headers });
}

/** The caller's view of a failed upstream call: its status (which the frontend reads), nothing else. `0` never landed. */
function upstreamError(status: number, cors: Headers): Response {
  if (status === 0) return json({ error: 'Upstream unreachable' }, 502, cors);
  return json({ error: 'Upstream error', status }, status === 429 ? 429 : 502, cors);
}

// Only these mean the key is wrong; 401/403 (a block), 408, 429 and 5xx are outages and never held.
const isRefusal = (status: number) => status === 400 || status === 404;

function refusal(status: number): Response {
  return new Response(null, {
    status: 200,
    headers: { [REFUSAL_HEADER]: String(status), 'Cache-Control': `public, max-age=${REFUSAL_TTL_SECONDS}` },
  });
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)$/;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function originAllowed(origin: string, env: Env, self: URL): boolean {
  if (allowedOrigins(env).includes(origin)) return true;
  // A Worker answering on localhost is `wrangler dev`, and so are its callers.
  return LOCAL_HOST.test(self.hostname) && LOCAL_ORIGIN.test(origin);
}

function allowedOrigins(env: Env): string[] {
  return (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

function corsHeaders(request: Request, env: Env, self: URL): Headers {
  const origin = request.headers.get('Origin') ?? '';

  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  });

  // Echo the origin only when it's on the list. Server-side callers (Next.js
  // SSR) send no Origin and are unaffected by CORS.
  if (origin && originAllowed(origin, env, self)) {
    headers.set('Access-Control-Allow-Origin', origin);
  }

  return headers;
}

function json(body: unknown, status: number, cors: Headers): Response {
  const headers = new Headers(cors);
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
}
