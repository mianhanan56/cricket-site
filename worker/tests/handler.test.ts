import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { addressBucket } from '../src/address';
import worker from '../src/index';

// The handler against a fake edge cache and a scripted upstream.
const cache = new Map<string, Response>();
const pending: Promise<unknown>[] = [];
let calls: string[] = [];
let upstream: (url: string) => Response | Promise<Response> = () => Response.json({ a: 1 });
let lastBody: string | undefined;

Object.assign(globalThis, {
  caches: {
    default: {
      match: async (req: Request) => cache.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => void cache.set(req.url, res.clone()),
    },
  },
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    lastBody = typeof init?.body === 'string' ? init.body : undefined;
    calls.push(url);
    return upstream(url);
  },
});
console.warn = () => {};

const SITE = 'https://pulsecrease.vercel.app';
const HOST = 'https://pulsecrease-api.example.workers.dev';
const SQL_ERROR = JSON.stringify({ error: { code: 'ER_SP_UNDECLARED_VAR', sql: 'SELECT pr.rating FROM players_ranking pr' } });

const hub = { idFromName: () => 'live', get: () => ({ fetch: async () => new Response('hub') }) };
const env = (extra: object = {}) => ({ ALLOWED_ORIGINS: SITE, LIVE_HUB: hub, ...extra }) as never;
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never;
const settle = () => Promise.all(pending.splice(0));

const get = (path: string, init: { headers?: Record<string, string>; env?: object; host?: string } = {}) =>
  worker.fetch(new Request(`${init.host ?? HOST}${path}`, { headers: init.headers }) as never, env(init.env), ctx);

beforeEach(() => {
  cache.clear();
  calls = [];
  upstream = () => Response.json({ a: 1 });
});

test('health says the Worker is up and nothing about where its data comes from', async () => {
  for (const path of ['/', '/health']) {
    const res = await get(path);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  }
});

test('an unknown path does not list the routes', async () => {
  const res = await get('/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'Not found' });
});

test("an upstream error reaches the caller as its status only", async () => {
  upstream = () => new Response(SQL_ERROR, { status: 400 });
  const res = await get('/rankings/players?page=2');
  const text = await res.text();
  assert.equal(res.status, 502);
  assert.deepEqual(JSON.parse(text), { error: 'Upstream error', status: 400 });
  for (const leak of ['SELECT', 'players_ranking', 'crickapi', 'goscorer', 'https://']) assert.ok(!text.includes(leak), leak);
});

test('an unreachable upstream is reported without the error text', async () => {
  upstream = () => {
    throw new Error('connect ECONNREFUSED 10.0.0.7:443');
  };
  const res = await get('/match/info?key=13Q6');
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'Upstream unreachable' });
});

test('a malformed key is refused before any upstream call', async () => {
  for (const key of ['A'.repeat(200), 'AUDIT%20KEY.0003', '%5E2MT']) {
    const res = await get(`/match/info?key=${key}`);
    assert.equal(res.status, 400);
  }
  assert.equal((await get('/rankings/players?page=AUDITPAGE')).status, 400);
  assert.equal(calls.length, 0);
});

test('a key the upstream refuses is asked for once, then answered from the cache', async () => {
  upstream = () => new Response('{"err":"Key Not found"}', { status: 400 });
  const first = await get('/player/overview?key=ZZZZ');
  await settle();
  const second = await get('/player/overview?key=ZZZZ');
  assert.equal(first.status, 502);
  assert.equal(second.status, 502);
  assert.deepEqual(await second.json(), { error: 'Upstream error', status: 400 });
  assert.equal(calls.length, 1);
});

test('an upstream outage or throttle is not held', async () => {
  for (const status of [500, 429, 401, 403]) {
    calls = [];
    upstream = () => new Response('busy', { status });
    const res = await get(`/player/overview?key=K${status}`);
    await settle();
    await get(`/player/overview?key=K${status}`);
    assert.equal(res.status, status === 429 ? 429 : 502);
    assert.equal(calls.length, 2, `status ${status}`);
  }
});

test('a refusal during a background refresh keeps the body being served', async () => {
  const served = await (await get('/match/info?key=13Q6')).text();
  await settle();
  for (const [url, res] of cache) {
    const headers = new Headers(res.headers);
    headers.set('x-worker-age-basis', '0');
    cache.set(url, new Response(await res.text(), { headers }));
  }

  upstream = () => new Response('gone', { status: 404 });
  const stale = await get('/match/info?key=13Q6');
  await settle();
  const after = await get('/match/info?key=13Q6');
  assert.equal(stale.headers.get('X-Worker-Cache'), 'STALE');
  assert.equal(after.status, 200);
  assert.equal(await after.text(), served);
});

test('a live copy past its limit waits for the upstream, and is served only if that fails', async () => {
  const age = async (seconds: number) => {
    for (const [url, res] of cache) {
      const headers = new Headers(res.headers);
      headers.set('x-worker-age-basis', String(Date.now() - seconds * 1000));
      cache.set(url, new Response(await res.text(), { headers }));
    }
  };
  const read = async (cursor = '') => {
    const res = await get(`/match/commentary?matchKey=10MI${cursor}`);
    const [ball] = (await res.json()) as { over: string }[];
    await settle();
    return [res.headers.get('X-Worker-Cache'), ball.over];
  };
  const at = (o: string) => (upstream = () => Response.json([{ type: 'b', id: 1, o }]));

  at('64.2');
  assert.deepEqual(await read(), ['MISS', '64.2']);
  at('64.3');
  await age(10);
  assert.deepEqual(await read(), ['STALE', '64.2']);
  at('65.3');
  await age(120);
  assert.deepEqual(await read(), ['MISS', '65.3']);
  upstream = () => new Response('busy', { status: 500 });
  await age(120);
  assert.deepEqual(await read(), ['STALE', '65.3']);

  // An older page never changes, so it is not worth a wait.
  at('40.1');
  await read('&lastDocId=1798459838468');
  await age(120);
  assert.deepEqual(await read('&lastDocId=1798459838468'), ['STALE', '40.1']);
});

test('an address over its rate is turned away before the route runs', async () => {
  const seen: string[] = [];
  const limiter = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: false }) };
  const res = await get('/match/info?key=13Q6', { env: { RATE_LIMITER: limiter }, headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal(res.status, 429);
  assert.ok(res.headers.get('Retry-After'));
  assert.deepEqual(seen, ['203.0.113.9']);
  assert.equal(calls.length, 0);
});

const SECRET = 's3cret-value';
const counted = () => {
  const seen: string[] = [];
  const limiter = (name: string) => ({ limit: async ({ key }: { key: string }) => (seen.push(`${name}:${key}`), { success: true }) });
  return { seen, env: { RATE_LIMITER: limiter('reader'), WORKER_PROXY_SECRET: SECRET } };
};

test("through the site's proxy, each reader is counted by their own address", async () => {
  const { seen, env } = counted();
  const via = (ip: string) => ({ 'CF-Connecting-IP': '76.76.21.21', 'x-pulse-proxy-secret': SECRET, 'x-pulse-client-ip': ip });
  await get('/health', { env, headers: via('203.0.113.9') });
  await get('/health', { env, headers: via('2001:db8::1') });
  await get('/health', { env, headers: { 'CF-Connecting-IP': '76.76.21.21', 'x-pulse-proxy-secret': SECRET } });
  // The site's own render is not limited.
  assert.deepEqual(seen, ['reader:203.0.113.9', 'reader:2001:db8:0:0::/64']);
});

test('answers the cache lacks have a rate of their own; the costly ones a lower one, and the site itself none', async () => {
  const over = (...names: string[]) => {
    const seen: string[] = [];
    const limiter = (name: string) => ({ limit: async ({ key }: { key: string }) => (seen.push(`${name}:${key}`), { success: !names.includes(name) }) });
    return { seen, env: { COLD_LIMITER: limiter('cold'), HEAVY_LIMITER: limiter('heavy'), RATE_LIMITER: limiter('all'), WORKER_PROXY_SECRET: SECRET } };
  };
  const reader = { 'x-pulse-proxy-secret': SECRET, 'x-pulse-client-ip': '203.0.113.9' };

  const fine = over();
  assert.equal((await get('/match/info?key=13Q6', { env: fine.env, headers: reader })).status, 200);
  await settle();
  assert.deepEqual(fine.seen, ['all:203.0.113.9', 'cold:203.0.113.9']);

  const spent = over('cold', 'heavy');
  const asked: string[] = [];
  const RECORDS_BUILDER = { idFromName: () => 'records', get: () => ({ fetch: async (url: string) => (asked.push(url), Response.json({})) }) };
  const env = { ...spent.env, RECORDS_BUILDER };
  calls = [];
  assert.equal((await get('/match/info?key=13Q6', { env, headers: reader })).status, 200, 'a cached answer is not counted');
  assert.deepEqual(spent.seen, ['all:203.0.113.9']);
  for (const path of ['/match/info?key=13Q7', '/mapping?t=ZZQ9', '/match/card?key=13Q7', '/match/story?key=13Q7', '/records/rivalry?a=O&b=Q', '/records/year?year=2009']) {
    const res = await get(path, { env, headers: reader });
    assert.equal(res.status, 429, path);
    assert.ok(res.headers.get('Retry-After'), path);
    await settle();
  }
  assert.deepEqual([calls, asked], [[], []], 'nothing went on');
  assert.deepEqual(spent.seen.filter((s) => !s.startsWith('all')).map((s) => s.split(':')[0]), ['cold', 'cold', 'cold', 'heavy', 'heavy', 'heavy']);

  // Past its time the copy still goes out, but isn't renewed on a spent reader's account.
  for (const [url, res] of cache) {
    const headers = new Headers(res.headers);
    headers.set('x-worker-age-basis', String(Date.now() - 400_000));
    cache.set(url, new Response(await res.text(), { headers }));
  }
  calls = [];
  const stale = await get('/match/info?key=13Q6', { env, headers: reader });
  await settle();
  assert.deepEqual([stale.status, stale.headers.get('X-Worker-Cache'), calls.length], [200, 'STALE', 0]);
  await get('/match/info?key=13Q6', { env: fine.env, headers: reader });
  await settle();
  assert.equal(calls.length, 1);

  // A refusal isn't cached, and the site's own render has no address to count.
  assert.equal((await get('/match/info?key=13Q7', { env, headers: { 'x-pulse-proxy-secret': SECRET } })).status, 200);
});

test('an IPv6 reader is one reader, whichever of their addresses they call from', () => {
  for (const ip of ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:eeee:dddd:cccc', '2001:0db8:0001:0002::']) assert.equal(addressBucket(ip), '2001:db8:1:2::/64', ip);
  assert.notEqual(addressBucket('2001:db8:1:3::1'), addressBucket('2001:db8:1:2::1'));
  assert.equal(addressBucket('::1'), '0:0:0:0::/64');
  assert.equal(addressBucket('203.0.113.9'), '203.0.113.9');
  assert.equal(addressBucket('::ffff:203.0.113.9'), '203.0.113.9');
  for (const bad of [null, '', 'unknown', '1::2::3', '1:2:3', '1:2:3:4:5:6:7:8:9', 'fffff::1', '1:2:3:4:5:6:7::8:9', 'x'.repeat(500)]) assert.equal(addressBucket(bad), 'unknown', String(bad));
});

test('a page in place of data is a failure: never cached, never served from the site', async () => {
  const page = () => new Response('<script>alert(1)</script>', { headers: { 'Content-Type': 'text/html' } });
  for (const path of ['/match/info?key=13Q6', '/mapping?t=ZQ1', '/matches/live']) {
    calls = [];
    upstream = page;
    const res = await get(path);
    assert.equal(res.status, 502, path);
    assert.ok(!(await res.text()).includes('script'), path);
    await settle();
    await get(path);
    assert.equal(calls.length, 2, `${path} was cached`);
  }

  upstream = () => Response.json({ a: 1 });
  const good = await (await get('/match/info?key=13Q6')).text();
  await settle();
  for (const [url, res] of cache) {
    const headers = new Headers(res.headers);
    headers.set('x-worker-age-basis', '0');
    cache.set(url, new Response(await res.text(), { headers }));
  }
  upstream = page;
  await get('/match/info?key=13Q6');
  await settle();
  assert.equal(await (await get('/match/info?key=13Q6')).text(), good, 'the last good copy stays');
});

test('data goes out as JSON, whatever type the upstream gives it', async () => {
  upstream = () => new Response('{"a":1}', { headers: { 'Content-Type': 'text/html' } });
  for (const path of ['/match/info?key=13Q6', '/match/info?key=13Q6', '/nope']) {
    const res = await get(path);
    assert.equal(res.headers.get('Content-Type'), 'application/json');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    await settle();
  }
});

test('a forwarded address without the right secret is ignored', async () => {
  const { seen, env } = counted();
  const headers = { 'CF-Connecting-IP': '198.51.100.7', 'x-pulse-client-ip': '203.0.113.9' };
  await get('/health', { env, headers });
  await get('/health', { env, headers: { ...headers, 'x-pulse-proxy-secret': 'guess' } });
  await get('/health', { env: { ...env, WORKER_PROXY_SECRET: undefined }, headers: { ...headers, 'x-pulse-proxy-secret': SECRET } });
  assert.deepEqual(seen, ['reader:198.51.100.7', 'reader:198.51.100.7', 'reader:198.51.100.7']);
});

test('only the site gets a CORS grant; localhost only from a local Worker', async () => {
  const grant = async (origin: string, host?: string) =>
    (await get('/health', { headers: { Origin: origin }, host })).headers.get('Access-Control-Allow-Origin');
  assert.equal(await grant(SITE), SITE);
  assert.equal(await grant('https://evil.example'), null);
  assert.equal(await grant(`${SITE}.evil.example`), null);
  assert.equal(await grant('null'), null);
  assert.equal(await grant('http://localhost:3005'), null);
  assert.equal(await grant('http://localhost:3005', 'http://localhost:8788'), 'http://localhost:3005');
  assert.equal(await grant('https://evil.example', 'http://localhost:8788'), null);
});

test('the live socket refuses other sites, and localhost in production', async () => {
  const dial = (origin?: string, host?: string) =>
    get('/live', { host, headers: { Upgrade: 'websocket', ...(origin ? { Origin: origin } : {}) } });
  assert.equal((await dial('https://evil.example')).status, 403);
  assert.equal((await dial('http://localhost:3005')).status, 403);
  assert.equal(await (await dial(SITE)).text(), 'hub');
  assert.equal(await (await dial('http://localhost:3005', 'http://localhost:8788')).text(), 'hub');
});

test('with the secret set, data reaches only the site; health stays open', async () => {
  const locked = { WORKER_PROXY_SECRET: SECRET };
  const direct = await get('/match/info?key=13Q6', { env: locked, headers: { Origin: SITE } });
  assert.equal(direct.status, 403);
  assert.deepEqual(await direct.json(), { error: 'Forbidden' });
  assert.equal((await get('/match/info?key=13Q6', { env: locked, headers: { 'x-pulse-proxy-secret': 'guess' } })).status, 403);
  assert.equal((await get('/nope', { env: locked })).status, 403);
  assert.equal(calls.length, 0);

  assert.equal((await get('/match/info?key=13Q6', { env: locked, headers: { 'x-pulse-proxy-secret': SECRET } })).status, 200);
  assert.equal((await get('/health', { env: locked })).status, 200);
  // Without a secret (a local Worker) nothing is locked.
  assert.equal((await get('/match/info?key=13Q6')).status, 200);
});

test('a locked live socket refuses a dial with no origin', async () => {
  const dial = (extra: object) => get('/live', { env: extra, headers: { Upgrade: 'websocket' } });
  assert.equal((await dial({ WORKER_PROXY_SECRET: SECRET })).status, 403);
  assert.equal(await (await dial({})).text(), 'hub');
});

test('a plain GET on /live is the long poll, and is locked like the data routes', async () => {
  const locked = { WORKER_PROXY_SECRET: SECRET };
  assert.equal((await get('/live?topics=matches', { env: locked, headers: { Origin: SITE } })).status, 403);
  const res = await get('/live?topics=matches', { env: locked, headers: { 'x-pulse-proxy-secret': SECRET } });
  assert.equal(await res.text(), 'hub');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
});

test('records send the fixed query and come back renamed', async () => {
  upstream = () =>
    Response.json({
      data: { getFinalData: { Bt: [], Bl: [{ w: 800, fk: '6M', mat: 133, avg: 22.7, sr: 55, er: 2.48, f: 67, tm: 'T', t: 45 }] } },
    });
  const res = await get('/records/top?type=1&format=3');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    batting: [],
    bowling: [{ player: '6M', team: 'T', matches: 133, wickets: 800, average: 22.7, strikeRate: 55, economy: 2.48, fiveWickets: 67 }],
  });
  const sent = JSON.parse(lastBody ?? '{}');
  assert.deepEqual(sent.variables, { type: 1, format: 3, page: 1, team: '-1' });
  assert.match(sent.query, /^query getFinalData/);
  assert.ok(calls[0].endsWith('crickapi.com/graphql'));
});

test("a team's records send its key, come back renamed and are cached apart from everyone's", async () => {
  upstream = () => Response.json({ data: { getFinalData: { Bt: [{ runs: 1, fk: 'A', tm: 'U' }], Bl: [] } } });
  assert.deepEqual(await (await get('/records/team?team=U')).json(), { batting: [{ player: 'A', team: 'U', runs: 1 }], bowling: [] });
  assert.equal(JSON.parse(lastBody ?? '{}').variables.team, 'U');
  await settle();
  await get('/records/top');
  await get('/records/team?team=O');
  assert.equal(calls.length, 3);
});

test('a GraphQL error is an upstream failure and is not cached', async () => {
  upstream = () => Response.json({ errors: [{ message: "Unknown column 'bat_balls'" }] });
  const res = await get('/records/top?type=0');
  assert.equal(res.status, 502);
  assert.equal(JSON.stringify(await res.json()).includes('bat_balls'), false);
  await settle();
  await get('/records/top?type=0');
  assert.equal(calls.length, 2);
});

test('a GraphQL answer with no data is a failure, and a refresh that gets one keeps the good list', async () => {
  const good = { data: { getFinalData: { Bt: [{ runs: 1, fk: 'A' }], Bl: [] } } };
  upstream = () => Response.json(good);
  const served = await (await get('/records/top?type=0&format=3')).text();
  await settle();
  for (const [url, res] of cache) {
    const headers = new Headers(res.headers);
    headers.set('x-worker-age-basis', '0');
    cache.set(url, new Response(await res.text(), { headers }));
  }

  for (const bad of [{ data: null }, { data: { getFinalData: null } }, { data: {} }]) {
    upstream = () => Response.json(bad);
    assert.equal((await get('/records/top?type=1&format=1')).status, 502, JSON.stringify(bad));
    await get('/records/top?type=0&format=3');
    await settle();
    assert.equal(await (await get('/records/top?type=0&format=3')).text(), served, JSON.stringify(bad));
  }
});

test('year records come from the builder, checked and cached; a year not built yet is a 404, held briefly', async () => {
  const asked: string[] = [];
  const records = {
    idFromName: () => 'records',
    get: () => ({
      fetch: async (url: string) => {
        asked.push(url);
        return url.includes('year=1999') ? Response.json({ error: 'Not built' }, { status: 404 }) : Response.json({ batting: [{ player: 'MZH' }] });
      },
    }),
  };
  const ask = (path: string) => get(path, { env: { RECORDS_BUILDER: records } });

  for (const bad of ['/records/year', '/records/year?year=2009&type=5', '/records/year?year=1800', '/records/year?year=2009&format=4']) {
    assert.equal((await ask(bad)).status, 400, bad);
  }
  assert.deepEqual(asked, []);

  const first = await ask('/records/year?year=2009&format=3&utm_source=x');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { batting: [{ player: 'MZH' }] });
  await settle();
  const again = await ask('/records/year?format=3&year=2009');
  assert.equal(again.headers.get('X-Worker-Cache'), 'HIT');
  assert.equal(asked.length, 1);
  assert.equal(asked[0], 'https://records.builder/year?format=3&page=1&type=0&year=2009');

  assert.equal((await ask('/records/year?year=1999')).status, 404);
  await settle();
  assert.equal((await ask('/records/year?year=1999')).status, 404);
  assert.equal(asked.length, 2, 'a missing year is held for a minute');
  assert.equal(calls.length, 0, 'the upstream is never called');
});

test("a scorecard keeps each batter's record and drops what follows it", async () => {
  upstream = () =>
    Response.json([{ c: 'QV', d: '167/4(114', b: ['C0N.10.8.0.1.112.160.1.OQC/16.67-94.79/x', '7WK/14.19-121.14', 'MDC/-', 'KLG'], a: ['QVP.34.24.0.1.9'] }]);
  assert.deepEqual(await (await get('/match/scorecard?key=15OG')).json(), [
    {
      teamKey: 'QV',
      total: '167/4(114',
      batting: ['C0N.10.8.0.1.112.160.1.OQC/16.67-94.79', '7WK/14.19-121.14', 'MDC/-', 'KLG'],
      bowling: ['QVP.34.24.0.1'],
    },
  ]);
});

// ---------------------------------------------------------------- The decoded match list

type Listed = Record<string, { homeTeam: { shortName: string }; note: { label: string } | null }>;
const listRow = (over: object = {}) => ({ b: 'HT1', c: 'HT2', q: '^HS', v: 'HV', fo: 'ODI', n: 5, d: 1, ti: 1_785_542_400_000, j: '90/4(18.2', ...over });
const listUpstream = (rowOver: object = {}, team = 'HT1') => (url: string) =>
  url.includes('mapping')
    ? Response.json({ t: [{ f_key: team, n: 'India', sn: 'IND' }], v: [], s: [], p: [], u: [] })
    : Response.json({ M1: listRow({ b: team, ...rowOver }), STUB: {} });
const hubAnswering = (answer: () => Response | Promise<Response>, asked: string[] = []) => ({
  LIVE_HUB: { idFromName: () => 'live', get: () => ({ fetch: async (input: string | Request) => (asked.push(String(input)), answer()) }) },
});

test('the match list comes decoded and named, from the cache while fresh, without troubling the hub', async () => {
  upstream = listUpstream();
  const asked: string[] = [];
  const res = await get('/matches/list', { env: hubAnswering(() => new Response('no'), asked) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  const list = (await res.json()) as Listed;
  assert.deepEqual(Object.keys(list), ['M1']);
  assert.equal(list.M1.homeTeam.shortName, 'IND');
  await settle();

  const reads = calls.length;
  assert.equal((await get('/matches/list')).headers.get('X-Worker-Cache'), 'HIT');
  assert.equal(calls.length, reads);
  assert.deepEqual(asked, []);
});

test('a list showing a break takes the hub’s word, asked again only when something about it moves', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const asked: string[] = [];
  let score = '90/4(18.2';
  const shown = async () => {
    upstream = listUpstream({ a: '$b', res: 'Drinks Break', j: score });
    const [runs, overs] = [Number(score.split('/')[0]), Number(score.split('(')[1])];
    const innings = [{ teamShortName: 'HT1', runs, wickets: 4, overs, teamId: 'HT1', inningsNumber: 1, phase: 'CURRENT' }];
    const env = hubAnswering(() => Response.json({ M1: { id: 'M1', note: null, scorecard: { innings } } }), asked);
    const list = (await (await get('/matches/list', { env })).json()) as Listed;
    await settle();
    return list.M1.note;
  };
  for (let i = 0; i < 5; i++) {
    assert.equal(await shown(), null);
    t.mock.timers.tick(20_000);
    cache.delete('https://matches.list/?shape=5');
  }
  assert.equal(asked.length, 5);

  asked.length = 0;
  for (let i = 0; i < 9; i++) {
    assert.equal(await shown(), null);
    t.mock.timers.tick(2_000);
    cache.delete('https://matches.list/?shape=5');
  }
  assert.deepEqual(asked, ['https://hub/list']);
  score = '92/4(18.3';
  await shown();
  assert.equal(asked.length, 2);
});

test('a hub that fails is left alone for a while, and a stored verdict that cannot be read is skipped', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30 * 60_000 });
  upstream = listUpstream({ a: '$b', res: 'Drinks Break' });
  const asked: string[] = [];
  const env = hubAnswering(() => Response.json({}, { status: 502 }), asked);
  for (let i = 0; i < 6; i++) {
    for (const body of ['{', '{}']) {
      cache.set('https://matches.list/judged?shape=5', new Response(body, { headers: { 'x-worker-age-basis': String(Date.now()) } }));
      assert.equal((await get('/matches/list', { env })).status, 200);
      await settle();
      cache.delete('https://matches.list/?shape=5');
    }
    t.mock.timers.tick(2_000);
  }
  assert.equal(asked.length, 2);
});

test('without the hub, the list still answers and still drops a break play goes on under', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60 * 60_000 });
  const answers = [() => new Response('no', { status: 502 }), () => Promise.reject(new Error('over quota')), () => Response.json({})];
  for (const [i, answer] of answers.entries()) {
    upstream = listUpstream({ a: '$b', res: 'Drinks Break', j: `9${i}/4(18.${i}` });
    const res = await get('/matches/list', { env: hubAnswering(answer) });
    assert.equal(((await res.json()) as Listed).M1.note?.label ?? null, i ? null : 'Drinks Break');
    await settle();
    cache.clear();
    t.mock.timers.tick(10_000);
  }
});

test('a match list that cannot be read or named is an error, or the last one while that is recent', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  upstream = () => new Response('<html>busy</html>');
  assert.equal((await get('/matches/list')).status, 502);
  upstream = (url) => (url.includes('mapping') ? new Response('no', { status: 500 }) : Response.json({ M1: listRow({ b: 'HT9' }) }));
  assert.equal((await get('/matches/list')).status, 502);

  t.mock.timers.tick(10_000);
  upstream = listUpstream({}, 'HT8');
  assert.equal((await get('/matches/list')).status, 200);
  await settle();
  upstream = () => new Response('no', { status: 500 });
  t.mock.timers.tick(20_000);
  const res = await get('/matches/list');
  assert.deepEqual([res.status, res.headers.get('X-Worker-Cache')], [200, 'STALE']);
  assert.ok(((await res.json()) as Listed).M1);
});

test('a names outage never swaps the full list for the few matches this isolate can name', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60_000 });
  const rows = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`M${i}`, listRow(i ? { b: `OUT${i}` } : {})]));
  upstream = () => Response.json({ t: [{ f_key: 'HT1', n: 'India' }, { f_key: 'HT2', n: 'Oman' }] });
  await get('/mapping?t=HT1,HT2');
  upstream = (url) => (url.includes('mapping') ? new Response('no', { status: 500 }) : Response.json(rows));
  const full = JSON.stringify(Object.fromEntries(Object.keys(rows).map((id) => [id, { id }])));
  cache.set('https://matches.list/?shape=5', new Response(full, { headers: { 'x-worker-age-basis': String(Date.now()) } }));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(5_000);
    const res = await get('/matches/list');
    assert.equal(Object.keys((await res.json()) as Listed).length, 10);
    await settle();
  }
});

test('an error sent as a names answer is not kept as one', async () => {
  upstream = () => Response.json({ error: 'busy' });
  assert.equal((await get('/mapping?t=ERR1')).status, 502);
  await settle();
  upstream = () => Response.json({ t: [{ f_key: 'ERR1', n: 'Back' }], v: [], s: [], p: [], u: [] });
  assert.equal((await get('/mapping?t=ERR1')).status, 200);
});

test('a match list the upstream refuses is asked for once, not on every poll', async () => {
  upstream = () => new Response('no', { status: 404 });
  for (let i = 0; i < 3; i++) {
    assert.equal((await get('/matches/list')).status, 502);
    await settle();
  }
  assert.equal(calls.length, 1);
});

test('the match list is locked to the site like the other data', async () => {
  assert.equal((await get('/matches/list', { env: { WORKER_PROXY_SECRET: 'held' } })).status, 403);
});

test('the hourly run looks in on the live hub, and on the push hub with no key set', async () => {
  const asked: string[] = [];
  const waits: Promise<unknown>[] = [];
  const stub = { idFromName: () => 'records', get: () => ({ fetch: async () => new Response(null, { status: 204 }) }) };
  const live = hubAnswering(() => new Response(null, { status: 204 }), asked);
  const push = hubAnswering(() => new Response(null, { status: 204 }), asked).LIVE_HUB;
  await worker.scheduled({} as never, env({ ...live, RECORDS_BUILDER: stub, PUSH_HUB: push }), { waitUntil: (p: Promise<unknown>) => waits.push(p) } as never);
  await Promise.all(waits);
  assert.deepEqual(asked, ['https://hub/kick', 'https://push/tidy']);
});

const partUpstream = (feed: () => object[] = () => []) => (url: string) => {
  if (url.includes('mapping')) return Response.json({ t: [{ f_key: 'HT1', n: 'Home', sn: 'HOM' }, { f_key: 'HT2', n: 'Away', sn: 'AWY' }], s: [{ f_key: 'HS', n: 'Cup' }], v: [], p: [{ f_key: 'K1', n: 'First Batter' }, { f_key: 'K2', n: 'Second Batter' }] });
  if (url.includes('getBallFeeds')) return Response.json(feed());
  if (url.includes('getSC4')) return Response.json([{ c: 'HT1', b: ['K1.50.60.4.1', 'K2.30.40.2.0'], d: '90/4(110' }]);
  return Response.json({ HM1: listRow() });
};

test('a card, a view and a story come decoded, checked and cached', async (t) => {
  // Past the rest a names failure in an earlier test left behind.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60 * 60_000 });
  upstream = partUpstream(() => [{ type: 'o', id: 5, inning: 0, on: 17, runs: 6, ow: 0, rb: '1.1.1.1.1.1', s: '88/4' }, { type: 'b', id: 4, inning: 0, o: '17.6', b: '1', c1: 'A to B', c2: 'pushed', s: '88/4' }]);
  const card = await get('/match/card?key=HM1&live=1');
  const [inn] = (await card.json()) as Array<{ teamShortName: string; phase: string; batting: Array<{ name: string }> }>;
  assert.deepEqual([inn.teamShortName, inn.phase, inn.batting[0].name], ['HOM', 'CURRENT', 'First Batter']);

  const view = (await (await get('/match/view?key=HM1')).json()) as { figures: { win: object } | null; balls: object[] };
  assert.ok(view.figures?.win);
  assert.equal(view.balls.length, 1);
  const story = (await (await get('/match/story?key=HM1')).json()) as { stamp: string; worms: Array<{ bars: object[] }> };
  assert.equal(story.stamp, '1:4:18');
  assert.equal(story.worms[0].bars.length, 1);

  await settle();
  const before = calls.length;
  for (const path of ['/match/card?key=HM1&live=1&final=1', '/match/view?key=HM1&again=1', '/match/story?key=HM1']) {
    assert.equal((await get(path)).headers.get('X-Worker-Cache'), 'HIT', path);
  }
  assert.equal(calls.length, before);

  for (const path of ['/match/card', '/match/view?key=../x', '/match/view?key=HM1&format=X', '/match/story?key=HM1&format=', '/match/card?key=HM1&perOver=0', '/match/card?key=HM1&live=2']) {
    assert.equal((await get(path)).status, 400, path);
  }
  assert.equal((await get('/match/view?key=HM1', { env: { WORKER_PROXY_SECRET: SECRET } })).status, 403);
});

test('a card the upstream refuses says so, and one whose names fail is not shown as keys', async () => {
  upstream = (url) => (url.includes('getSC4') ? new Response('no', { status: 404 }) : partUpstream()(url));
  const res = await get('/match/card?key=NOPE');
  assert.deepEqual([res.status, await res.json()], [502, { error: 'Upstream error', status: 404 }]);

  upstream = (url) => {
    if (url.includes('mapping')) return new Response('busy', { status: 500 });
    return url.includes('getSC4') ? Response.json([{ c: 'HT1', b: ['NEWP.50.60.4.1'], d: '50/0(60' }]) : partUpstream()(url);
  };
  assert.equal((await get('/match/card?key=HM2')).status, 502);
});

test('events answer for every match from the hub, and for one from its balls', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 4 * 60 * 60_000 });
  upstream = partUpstream(() => [{ type: 'b', id: 4, inning: 0, o: '17.6', b: '6', c1: 'A to B', c2: 'over long on', s: '88/4' }]);
  const asked: string[] = [];
  const all = await get('/match/events', { env: hubAnswering(() => Response.json([{ key: 'start:HM1' }]), asked) });
  assert.deepEqual(((await all.json()) as { events: object[] }).events, [{ key: 'start:HM1' }]);
  assert.ok(asked.some((url) => url.endsWith('/events')));

  const one = (await (await get('/match/events?key=HM1')).json()) as { ts: number; events: Array<{ key: string }> };
  assert.deepEqual([one.ts, one.events.map((e) => e.key)], [Date.now(), ['six:HM1:4']]);
  assert.equal((await get('/match/events?key=../x')).status, 400);
});

test('a card is still shown while the match list cannot be read', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * 60 * 60_000 });
  const up = partUpstream();
  upstream = (url) => (url.includes('getLiveMatches') ? new Response('busy', { status: 500 }) : up(url));
  const res = await get('/match/view?key=HM1');
  const view = (await res.json()) as { innings: object[]; figures: null };
  assert.deepEqual([res.status, view.innings.length, view.figures], [200, 1, null]);
  assert.equal((await get('/match/events?key=HM1')).status, 502, 'no events is not the same as not knowing');
});
