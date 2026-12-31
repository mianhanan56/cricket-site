import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readCard, type PlayerMatch } from '../src/records/card';
import { bestBowling, highScores, packMatch, rankRivalry, rankYear, Tally, unpackMatch } from '../src/records/totals';
import { fixtureMatch, HUNDRED, LEAGUES, officialSeries, READS_PER_DAY, RecordsBuilder } from '../src/records/builder';
import { Sql } from './stubs/sql';

// A 1950 Test as the upstream sends it (trimmed): Australia (Q) v England (S).
const CARD_1950 = [
  {
    a: ['MZU.28.72.4.3', 'MZN.45.101.4.4'],
    b: ['BCN.1.0.0.0..228.2.MZN.MZJ/11.38-0.00/', 'BCK.41.0.5.0..226.2.MZU.MZN/21.15-0.00/', 'MZG.1.0.0.0/-'],
    c: 'Q',
    d: '228/10(335',
  },
  {
    a: ['BCN.35.66.2.5', 'BCK.1.6.0.0'],
    b: ['MZJ.8.0.0.0/-', 'MZN/-', 'MZH.12.0.0.0..49.1.BCN/-/'],
    c: 'S',
    d: '68/7(132',
  },
  { a: ['MZN.9.41.2.3'], b: ['BCN/11.38-0.00', 'BCK.0.0.0.0/21.15-0.00'], c: 'Q', d: '32/7(83' },
  {
    a: ['BCN.30.66.2.2'],
    b: ['MZJ.62.0.7.0/-', 'MZN.0.0.0.0..23.2.MZG.MSK/-/', 'MZH.101.180.9.2.300.150.11/-/', 'MZU.5.9.1.0.0.0.13/-/'],
    c: 'S',
    d: '122/10(228',
  },
];

const byKey = (lines: ReturnType<typeof readCard>) => new Map((lines ?? []).map((p) => [p.player, p]));

test('a card gives each player their match: unbeaten innings, did-not-bat and bowling', () => {
  const p = byKey(readCard(CARD_1950, ['Q', 'S']));
  const mzj = p.get('MZJ')!;
  assert.deepEqual([mzj.team, mzj.inns, mzj.notOuts, mzj.runs, mzj.high, mzj.highNotOut, mzj.fifties, mzj.fours], ['S', 2, 2, 70, 62, true, 1, 7]);
  // No balls on a 1950 card: the runs stay, the strike rate has nothing to go on.
  assert.deepEqual([mzj.balls, mzj.ballsRuns], [0, 0]);

  const bcn = p.get('BCN')!;
  assert.deepEqual([bcn.team, bcn.inns, bcn.runs], ['Q', 1, 1], 'a bare key in the third innings is no innings');
  assert.deepEqual([bcn.bowlInns, bcn.bowlBalls, bcn.bowlRuns, bcn.wickets, bcn.maidens, bcn.fiveWickets], [2, 132, 65, 7, 4, 1]);
  assert.deepEqual([bcn.bestWickets, bcn.bestRuns], [5, 35]);

  const mzn = p.get('MZN')!;
  assert.deepEqual([mzn.team, mzn.inns, mzn.notOuts, mzn.runs, mzn.wickets, mzn.bestWickets, mzn.bestRuns], ['S', 1, 0, 0, 7, 4, 45]);
});

test('retired hurt is an unbeaten innings and absent hurt is none; a hundred counts with its balls', () => {
  const p = byKey(readCard(CARD_1950, ['Q', 'S']));
  const mzh = p.get('MZH')!;
  assert.deepEqual([mzh.inns, mzh.notOuts, mzh.runs, mzh.hundreds, mzh.balls, mzh.ballsRuns, mzh.sixes], [2, 1, 113, 1, 180, 101, 2]);
  const mzu = p.get('MZU')!;
  assert.deepEqual([mzu.inns, mzu.runs, mzu.wickets], [0, 0, 3]);
});

test('a card with no innings started is no match', () => {
  assert.equal(readCard([], ['Q', 'S']), null);
  assert.equal(readCard({ 0: { b: ['A', 'B'], c: 'Q' } }, ['Q', 'S']), null);
  assert.equal(readCard('nope', ['Q', 'S']), null);
});

test('a year adds matches up and ranks each list, packed and unpacked on the way', () => {
  const one = readCard(CARD_1950, ['Q', 'S'])!;
  const two = unpackMatch(packMatch(one));
  assert.deepEqual(two, one);

  const year = rankYear([two, two]);
  assert.equal(year.matches, 2);
  const runs = year.batting[0];
  assert.equal(runs[0].player, 'MZH');
  assert.deepEqual([runs[0].matches, runs[0].innings, runs[0].runs, runs[0].highScore, runs[0].highScoreNotOut], [2, 4, 226, 101, true]);
  assert.equal(runs[0].strikeRate, 56.11);

  const mzj = runs.find((r) => r.player === 'MZJ')!;
  assert.equal(mzj.average, null, 'never out');
  assert.equal(mzj.strikeRate, null, 'no balls recorded');

  const wickets = year.bowling[1];
  // Level on wickets: fewer runs conceded ranks first.
  assert.deepEqual(wickets.map((r) => [r.player, r.wickets]), [['MZN', 14], ['BCN', 14], ['MZU', 6]]);
  assert.equal(wickets[1].bestBowling, '5/35');
  assert.equal(wickets[1].economy, 2.95);

  assert.deepEqual(year.batting[6].map((r) => r.player), ['MZH'], 'only players with a hundred');
});

test('single-innings lists take both innings of a Test, not outs first on a tie, and name the opponent', () => {
  const none = { inns: 0, notOuts: 0, runs: 0, balls: 0, ballsRuns: 0, fours: 0, sixes: 0, high: 0, highNotOut: false, hundreds: 0, fifties: 0,
    bowlInns: 0, bowlBalls: 0, bowlRuns: 0, wickets: 0, maidens: 0, fiveWickets: 0, bestWickets: 0, bestRuns: 0 };
  const player = (p: Partial<PlayerMatch> & { player: string; team: string }): PlayerMatch => ({ ...none, ...p });
  const test1 = { key: 'M1', format: 3, t: Date.UTC(2018, 11, 31, 22), t1: 'R', t2: 'S', lines: [
    player({ player: 'A', team: 'R', inns: 2, notOuts: 1, runs: 300, high: 200, highNotOut: false, balls: 500, fours: 30 }),
    player({ player: 'B', team: 'S', bowlInns: 2, bowlBalls: 200, bowlRuns: 90, wickets: 9, bestWickets: 6, bestRuns: 50 }),
  ] };
  const odi = { key: 'M2', format: 1, t: Date.UTC(2019, 5, 1, 9), t1: 'S', t2: 'R', lines: [
    player({ player: 'A', team: 'R', inns: 1, runs: 100, high: 100, balls: 90, fours: 9, sixes: 2 }),
    player({ player: 'B', team: 'S', bowlInns: 1, bowlBalls: 60, bowlRuns: 45, wickets: 6, bestWickets: 6, bestRuns: 45 }),
    player({ player: 'C', team: 'S', inns: 1 }),
  ] };
  const scores = highScores([odi, test1], 2019);
  assert.deepEqual(scores.map((r) => [r.runs, r.notOut, r.match, r.balls]), [[200, false, 'M1', null], [100, true, 'M1', null], [100, false, 'M2', 90]]);
  assert.deepEqual(scores.map((r) => r.nth), [1, 2, 1]);
  assert.deepEqual([scores[0].opponent, scores[2].opponent, scores[2].sixes], ['S', 'S', 2]);
  assert.equal(scores[0].date, '2019-01-01', 'a New Year start in New Zealand is still the old year in UTC');
  assert.deepEqual(bestBowling([test1, odi], 2019).map((r) => [r.wickets, r.runs, r.balls, r.opponent]), [[6, 45, 60, 'R'], [6, 50, null, 'R'], [3, 40, null, 'R']]);
});

test('only finished international-format rows with both sides become matches', () => {
  const row = { mf: 'ZN8', status: 2, ft: 3, fo: 'Test', t1f: 'Q', t2f: 'S', date: '12/1/1950', t: -602281800000 };
  assert.deepEqual(fixtureMatch(row, 3), { key: 'ZN8', format: 3, year: 1950, t: -602281800000, t1: 'Q', t2: 'S', result: null });
  assert.equal(fixtureMatch({ ...row, result: ' Australia won by 28 runs ' }, 3)?.result, 'Australia won by 28 runs');
  assert.equal(fixtureMatch({ ...row, fo: undefined }, 3)?.year, 1950, 'old rows carry no label');
  for (const bad of [{ status: 0 }, { ft: 1 }, { fo: 'Multi Day' }, { fo: 'Youth ODI' }, { mf: undefined }, { t2f: '' }]) {
    assert.equal(fixtureMatch({ ...row, ...bad }, 3), null, JSON.stringify(bad));
  }
});

test('a league row counts only from a competition with T20 status, never a warm-up', () => {
  const row = { mf: 'L9', status: 2, ft: 2, fo: 'T20', st: 5, t1f: 'K', t2f: 'I', date: '4/18/2008', t: Date.UTC(2008, 3, 18, 14) };
  assert.equal(fixtureMatch(row, LEAGUES)?.year, 2008);
  for (const bad of [{ st: 27 }, { st: 4 }, { fo: 'Match' }, { fo: 'T20I' }, { ft: 1 }, { status: 1 }]) {
    assert.equal(fixtureMatch({ ...row, ...bad }, LEAGUES), null, JSON.stringify(bad));
  }
  assert.equal(fixtureMatch(row, 2), null, 'and never as a T20I');

  const mixed = { ...row, st: 27, sf: 'S1' };
  assert.equal(fixtureMatch(mixed, LEAGUES, (sf) => sf === 'S1')?.key, 'L9', 'a mixed-bag row counts when its series is official');
  assert.equal(fixtureMatch({ ...mixed, fo: 'Match' }, LEAGUES, () => true), null);

  const hundred = { ...row, ft: 5, fo: undefined, st: 18, date: '8/5/2025', t: Date.UTC(2025, 7, 5) };
  assert.deepEqual([fixtureMatch(hundred, HUNDRED)?.format, fixtureMatch(hundred, HUNDRED)?.year], [LEAGUES, 2025]);
  assert.equal(fixtureMatch({ ...hundred, st: 27 }, HUNDRED), null, 'Sharjah Hundred is not The Hundred');
});

test('a mixed-bag series counts by name only with official T20 status', () => {
  for (const name of [
    'CSA T20 Challenge 2023', 'CSA Pro T20 Cup 2026', 'Pakistan National T20 2026', 'National T20 Cup Silver 2026',
    'Champions T20 Cup 2025', 'Shpageeza Cricket League 2026', 'Afghanistan National T20 Cup 2026', 'Global Super League 2026',
    'Ireland Inter-Provincial Twenty20 Trophy 2026', 'England A vs Pakistan A in UAE 2026', 'West Indies A tour of Nepal 2025',
    "Men’s T20 Emerging Asia Cup 2024", 'Global T20 Canada 2026', 'Bangladesh T20 Cup 2026', 'England Lions v India A 2026',
  ]) assert.ok(officialSeries(name), name);
  for (const name of [
    'Delhi Premier T20 League 2026', 'National T20 Qualifiers 2026', 'Legends League Cricket 2026', 'Hong Kong A tour of Malaysia 2026',
    'T20 World Cup Warm up 2026', 'European T20 Premier League 2026', 'Oman D20 League 2026', 'Big Cricket League 2026', '',
  ]) assert.ok(!officialSeries(name), name);
});

// The builder against an in-memory SQLite and a scripted upstream.
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22);
const fixture = (mf: string, t1f: string, t2f: string, date: string, extra: object = {}) => ({
  mf, t1f, t2f, date, t: Date.parse(date), status: 2, ft: 3, fo: 'Test', ...extra,
});
let pages: Record<string, unknown[]>;
let cards: Record<string, () => Response>;
let teams: Record<string, number>;
let calls: string[];
let series: Record<string, string>;
let seriesDown: boolean;
let busy: Set<string>;

Object.assign(globalThis, {
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (url.includes('/fixture/getFixture')) {
      const list = body.tl[2] === 0 ? (body.tl[1] === HUNDRED ? 'H' : 'L') : body.tl[1];
      calls.push(`page ${list} ${body.page}`);
      if (busy.has(`${list}:${body.page}`)) return new Response('slow down', { status: 429 });
      return Response.json(pages[`${list}:${body.page}`] ?? []);
    }
    if (url.includes('/mapping/getHomeMapData')) {
      calls.push(`series ${body.s.join(',')}`);
      if (seriesDown) return new Response('busy', { status: 503 });
      return Response.json({ s: body.s.filter((k: string) => k in series).map((k: string) => ({ f_key: k, n: series[k] })) });
    }
    if (url.includes('/graphql')) {
      calls.push(`team ${body.variables.team}`);
      return Response.json({ data: { getFinalData: { Bt: Array(teams[body.variables.team] ?? 0).fill({ fk: 'X' }) } } });
    }
    const key = new URL(url).searchParams.get('key')!;
    calls.push(`card ${key}`);
    return cards[key]?.() ?? Response.json([]);
  },
});
console.warn = () => {};

function builder(sql = new Sql()) {
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql,
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => void (alarm = at),
    },
  };
  const b = new RecordsBuilder(ctx as never, {});
  return { b, alarm: () => alarm, sql: ctx.storage.sql };
}

// The fake lists end in 2025, well after each format's real start, so a walk only ends after
// three empty pages half an hour apart.
const WALK_TICKS = 3;
const WALK_GAP = 30 * 60_000;
async function walk(b: RecordsBuilder, t: { mock: { timers: { setTime(ms: number): void } } }, from = NOW) {
  for (let i = 0; i < WALK_TICKS; i++) {
    t.mock.timers.setTime(from + i * WALK_GAP);
    await b.alarm();
  }
  return from + (WALK_TICKS - 1) * WALK_GAP;
}

const ask = async (b: RecordsBuilder, path: string) => (await b.fetch(new Request(`https://records${path}`))).json() as Promise<any>;

beforeEach(() => {
  calls = [];
  teams = { Q: 5, S: 5, '1MB': 0 };
  series = { S1: 'Delhi Premier T20 League 2025', S2: 'CSA T20 Challenge 2025' };
  seriesDown = false;
  busy = new Set();
  pages = {
    '3:0': [fixture('T1', 'Q', 'S', '12/1/2026'), fixture('T0', 'Q', 'S', '12/30/2026', { status: 0 })],
    '3:-1': [fixture('W1', '1MB', 'S', '11/20/2025'), fixture('T2', 'Q', 'S', '11/25/2025'), fixture('A1', 'Q', 'S', '11/1/2025', { fo: 'Multi Day' })],
    '1:-1': [fixture('O1', 'Q', 'S', '10/5/2025', { ft: 1, fo: 'ODI' })],
    '2:-1': [fixture('I1', 'Q', 'S', '9/5/2025', { ft: 2, fo: 'T20I' })],
    // The leagues' list: an IPL match, a minor league and an official cup from the mixed bag (27), and an IPL warm-up.
    'L:-1': [
      fixture('L1', 'Q', 'S', '8/5/2025', { ft: 2, fo: 'T20', st: 5 }),
      fixture('L2', 'Q', 'S', '8/6/2025', { ft: 2, fo: 'T20', st: 27, sf: 'S1' }),
      fixture('L3', 'Q', 'S', '8/7/2025', { ft: 2, fo: 'Match', st: 5 }),
      fixture('L5', 'Q', 'S', '8/8/2025', { ft: 2, fo: 'T20', st: 27, sf: 'S2' }),
    ],
    // The Hundred's list, with a Sharjah Hundred match.
    'H:-1': [
      fixture('H1', 'Q', 'S', '8/9/2025', { ft: 5, fo: undefined, st: 18 }),
      fixture('H2', 'Q', 'S', '8/10/2025', { ft: 5, fo: undefined, st: 27 }),
    ],
  };
  cards = {
    T1: () => Response.json(CARD_1950), T2: () => Response.json(CARD_1950), O1: () => Response.json(CARD_1950),
    I1: () => Response.json(CARD_1950), L1: () => Response.json(CARD_1950), L5: () => Response.json(CARD_1950),
    H1: () => Response.json(CARD_1950),
  };
});

test('the builder lists, checks the sides, reads the cards and serves finished years', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b, alarm } = builder();
  await ask(b, '/kick');
  assert.ok(alarm(), 'a request starts the schedule');

  const walked = await walk(b, t);
  assert.ok(calls.includes('card T1') && calls.includes('card T2'));
  assert.ok(!calls.includes('card W1'), 'a warm-up against an XI is never read');
  assert.ok(!calls.some((c) => c === 'card A1' || c === 'card T0'), 'unofficial and unfinished matches are not listed');

  const { years, building, allTime } = await ask(b, '/years');
  assert.deepEqual(years, { 3: [2026, 2025], 1: [2025], 2: [2025], '-1': [2026, 2025], 20: [2025] });
  assert.equal(building, false);
  assert.deepEqual(allTime, [20]);

  const top = await ask(b, '/year?format=3&year=2025&type=0&page=1');
  assert.equal(top.batting[0].player, 'MZH');
  assert.equal((await ask(b, '/year?format=-1&year=2026&type=1&page=1')).bowling[0].player, 'MZN');
  assert.equal((await b.fetch(new Request('https://records/year?format=1&year=2026&type=0&page=1'))).status, 404);
  assert.equal((await b.fetch(new Request('https://records/year?format=1&year=2026&type=7&page=1'))).status, 404);
  const high = (await ask(b, '/year?format=-1&year=2025&type=7&page=1')).innings;
  assert.deepEqual([high[0].player, high[0].runs, high[0].notOut], ['MZH', 101, true]);
  assert.deepEqual([...new Set(high.map((r: { format: number }) => r.format))].sort(), [1, 2, 3]);
  assert.equal((await ask(b, '/year?format=3&year=2025&type=8&page=1')).figures[0].match, 'T2');

  // T20 is the T20I, the IPL match, the official cup and The Hundred; the minor league, the warm-up
  // and Sharjah Hundred are never read. The series names are looked up once.
  for (const k of ['card L1', 'card L5', 'card H1']) assert.ok(calls.includes(k), k);
  for (const k of ['card L2', 'card L3', 'card H2']) assert.ok(!calls.includes(k), k);
  assert.deepEqual(calls.filter((c) => c.startsWith('series')), ['series S1,S2']);
  assert.ok(!calls.some((c) => c.startsWith('team') && c !== 'team Q' && c !== 'team S' && c !== 'team 1MB'));
  assert.equal((await ask(b, '/year?format=20&year=2025&type=0&page=1')).batting[0].matches, 4);
  assert.equal((await ask(b, '/year?format=-1&year=2025&type=0&page=1')).batting[0].matches, 3, 'internationals only');
  assert.equal((await ask(b, '/t20?type=0&page=1')).batting[0].matches, 4);
  assert.deepEqual(
    [...new Set((await ask(b, '/year?format=20&year=2025&type=7&page=1')).innings.map((r: { match: string }) => r.match))].sort(),
    ['H1', 'I1', 'L1', 'L5']
  );
  assert.ok(!(await ask(b, '/rivalry?a=Q&b=S')).meetings.some((m: { key: string }) => m.key === 'L1'), 'a league match is no meeting');

  // Everything is in: the next look is the hourly upkeep, which reads back to the newest result it had.
  assert.equal(alarm(), walked + 60 * 60_000);
  calls = [];
  t.mock.timers.setTime(walked + 60 * 60_000);
  pages['3:0'].push(fixture('T3', 'Q', 'S', '12/20/2026'));
  cards.T3 = () => Response.json(CARD_1950);
  await b.alarm();
  assert.equal(calls.filter((c) => c.startsWith('page')).length, 20, 'four pages a list, read together');
  assert.ok(calls.includes('card T3'));
  assert.equal((await ask(b, '/year?format=3&year=2026&type=0&page=1')).batting[0].matches, 2);
});

test('a failed card is retried later and holds its year back until then', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  cards.T2 = () => new Response('busy', { status: 503 });
  const { b } = builder();
  const walked = await walk(b, t);
  assert.deepEqual((await ask(b, '/years')).years[3], [2026]);

  cards.T2 = () => Response.json(CARD_1950);
  t.mock.timers.setTime(walked + 6 * 60 * 60_000);
  await b.alarm();
  assert.deepEqual((await ask(b, '/years')).years[3], [2026, 2025]);
});

test('a challenge stops the builder for good', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  cards.T1 = () => new Response('<html>verify you are human</html>', { status: 403, headers: { 'Content-Type': 'text/html' } });
  const { b, alarm } = builder();
  await b.alarm();
  const status = await ask(b, '/status');
  assert.match(status.halted, /403/);
  const before = alarm();
  calls = [];
  await b.alarm();
  assert.deepEqual(calls, [], 'no upstream call once halted');
  assert.equal(alarm(), before, 'and no new schedule');
});

test('past its daily write budget the builder waits for the next UTC day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 5 * 60 * 60_000 });
  const { b, alarm, sql } = builder();
  await b.alarm();
  const [day, writes] = String(sql.exec("SELECT v FROM meta WHERE k = 'writes'").one().v).split(':');
  assert.equal(day, '2026-12-22');
  assert.ok(Number(writes) > 10, 'a tick counts what it wrote');

  sql.exec("UPDATE meta SET v = '2026-12-22:40000' WHERE k = 'writes'");
  calls = [];
  await b.alarm();
  assert.deepEqual(calls, []);
  assert.equal(alarm(), NOW + DAY + 5 * 60_000);
});

test('past its league allowance the walk and cards of the leagues wait, the internationals go on', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW + 5 * 60 * 60_000 });
  const { b, sql } = builder();
  sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES ('writes', '2026-12-22:30000')");
  await b.alarm();
  assert.ok(calls.includes('page 3 0'));
  assert.ok(!calls.some((c) => c.startsWith('page L') || c.startsWith('page H') || c === 'card L1'));
});

test('a failed series lookup holds the leagues page back for the next tick', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  seriesDown = true;
  const { b, sql } = builder();
  await b.alarm();
  assert.ok(calls.includes('series S1,S2'));
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 0, 'nothing taken from the page');
  assert.match((await ask(b, '/status')).lastError, /series/);

  seriesDown = false;
  t.mock.timers.setTime(NOW + 5 * 60_000);
  await b.alarm();
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 2);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key = 'L2'").one().n, 0);
});

test('a 429 while the pages are read takes no league page without its series names', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  busy.add('L:-2');
  const { b, sql } = builder();
  await b.alarm();
  assert.ok(calls.includes('page L -1'));
  assert.ok(!calls.some((c) => c.startsWith('series')));
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 0);
  assert.equal(sql.exec("SELECT v FROM meta WHERE k = 'walk:6'").toArray()[0]?.v ?? null, null, 'the walk does not move on');

  busy.clear();
  t.mock.timers.setTime(NOW + 6 * 60 * 60_000);
  await b.alarm();
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 2);
});

test('a series the answers leave out holds the page until three misses an hour apart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  delete series.S2;
  const { b, sql } = builder();
  const taken = () => sql.exec("SELECT key FROM matches WHERE key IN ('L1', 'L5')").toArray().map((r) => r.key);
  for (const at of [0, 5 * 60_000, 60 * 60_000]) {
    t.mock.timers.setTime(NOW + at);
    await b.alarm();
    assert.deepEqual(taken(), [], `held at +${at / 60_000}m`);
  }
  assert.deepEqual(sql.exec("SELECT name, misses FROM series WHERE key = 'S2'").one(), { name: null, misses: 2 });
  assert.equal(sql.exec("SELECT name FROM series WHERE key = 'S1'").one().name, 'Delhi Premier T20 League 2025', 'a named key is kept');

  calls = [];
  t.mock.timers.setTime(NOW + 2 * 60 * 60_000);
  await b.alarm();
  assert.deepEqual(calls.filter((c) => c.startsWith('series')), ['series S2,S1'], 'a named series rides along');
  assert.deepEqual(taken(), ['L1'], 'the third miss stores it blank and the page is taken without it');
});

test('an answer that names nothing is an outage: no key counts a miss', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const named = { ...series };
  series = {};
  const { b, sql } = builder();
  for (const h of [0, 1, 2, 3]) {
    t.mock.timers.setTime(NOW + h * 60 * 60_000);
    await b.alarm();
  }
  assert.equal(sql.exec('SELECT COUNT(*) AS n FROM series').one().n, 0);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 0);

  series = named;
  t.mock.timers.setTime(NOW + 4 * 60 * 60_000);
  await b.alarm();
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key IN ('L1', 'L5')").one().n, 2);
});

test('v3 walks the leagues again and keeps what is stored', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b, sql } = builder();
  await walk(b, t);
  assert.ok(sql.exec("SELECT v FROM meta WHERE k = 'walked:6'").toArray().length);
  sql.exec("UPDATE meta SET v = '2' WHERE k = 'schema'");
  const again = builder(sql);
  const meta = (k: string) => sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v ?? null;
  assert.deepEqual([meta('walked:6'), meta('walk:6'), meta('t20_all_at'), meta('schema')], [null, null, null, '3']);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM matches WHERE format = 6 AND state = 1").one().n, 3);
  assert.deepEqual((await ask(again.b, '/years')).years[20], [2025], 'a published year stays while the walk fills it in');
  assert.deepEqual((await ask(again.b, '/years')).allTime, [], 'all-time waits for the walk');
});

test('a tally keeps each player in their latest side, whatever order the matches come in', () => {
  const one = readCard(CARD_1950, ['Q', 'S'])!;
  const moved = one.map((p) => (p.player === 'MZH' ? { ...p, team: 'X' } : p));
  const tally = new Tally();
  tally.add(moved, 200);
  tally.add(one, 100);
  const mzh = tally.totals().find((p) => p.player === 'MZH')!;
  assert.deepEqual([mzh.team, mzh.matches, tally.matches], ['X', 2, 2]);
});

test('a T20 change inside the hour after an all-time build is ranked in once the hour is up', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b, sql } = builder();
  const walked = await walk(b, t);
  assert.equal((await ask(b, '/t20?type=0&page=1')).batting[0].matches, 4);

  // A new league match lands ten minutes after the last all-time build: too soon to rank again.
  const later = walked + 60 * 60_000;
  pages['L:0'] = [fixture('L4', 'Q', 'S', '12/21/2026', { ft: 2, fo: 'T20', st: 6 })];
  cards.L4 = () => Response.json(CARD_1950);
  sql.exec("UPDATE meta SET v = ? WHERE k = 't20_all_at'", String(later - 10 * 60_000));
  t.mock.timers.setTime(later);
  await b.alarm();
  assert.ok(calls.includes('card L4'));
  assert.equal((await ask(b, '/t20?type=0&page=1')).batting[0].matches, 4);

  // Nothing new after that, yet the next look an hour on ranks it in.
  t.mock.timers.setTime(later + 60 * 60_000);
  await b.alarm();
  assert.equal((await ask(b, '/t20?type=0&page=1')).batting[0].matches, 5);
});

test('a super over is no part of a one-day or T20 record', () => {
  const superOver = [...CARD_1950.slice(0, 2), { a: ['BCN.20.6.0.2'], b: ['MZH.15.4.1.1/-'], c: 'Q', d: '15/0(6' }];
  const p = byKey(readCard(superOver, ['Q', 'S'], true));
  assert.equal(p.get('BCN')!.wickets, 5);
  assert.equal(p.get('MZH')!.runs, 12);
  assert.equal(byKey(readCard(superOver, ['Q', 'S'], false)).get('BCN')!.wickets, 7, 'a Test counts every innings');
});

test('a challenge mid-batch stops the calls not yet started', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  pages['3:0'] = Array.from({ length: 20 }, (_, i) => fixture(`C${i}`, 'Q', 'S', `11/${i + 1}/2026`));
  cards = { C19: () => new Response('denied', { status: 403 }) };
  const { b } = builder();
  await b.alarm();
  const read = calls.filter((c) => c.startsWith('card')).length;
  assert.ok(read <= 4, `only the calls already in flight, got ${read}`);
  assert.match((await ask(b, '/status')).halted, /403/);
});

test('HTML in a 200 is a challenge; an HTML 503 is an outage to retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  cards.T1 = () => new Response('<!doctype html><title>Just a moment</title>', { status: 200 });
  let { b } = builder();
  await b.alarm();
  assert.match((await ask(b, '/status')).halted, /web page/);

  cards.T1 = () => new Response('<html>Bad gateway</html>', { status: 503, headers: { 'Content-Type': 'text/html' } });
  ({ b } = builder());
  await b.alarm();
  const status = await ask(b, '/status');
  assert.equal(status.halted, null);
  assert.match(status.lastError, /cards: 1 failed/);
});

test('an odd card body is retried, never taken for an abandoned match', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  cards.T2 = () => Response.json({ error: 'temporarily unavailable' });
  const { b, sql } = builder();
  await walk(b, t);
  const kept = sql.exec("SELECT state, tries FROM matches WHERE key = 'T2'").one();
  assert.equal(kept.state, 0);
  assert.ok(Number(kept.tries) >= 1);

  cards.T2 = () => Response.json([{ b: ['A', 'B'], c: 'Q' }, { b: ['C'], c: 'S' }]);
  t.mock.timers.setTime(NOW + DAY);
  await b.alarm();
  assert.equal(sql.exec("SELECT state FROM matches WHERE key = 'T2'").one().state, 2, 'a real card with no play');
  assert.equal((await ask(b, '/status')).matches.noPlay, 2, 'and the warm-up');
});

test('after a long gap, upkeep reads back until it meets what it had already listed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b, sql } = builder();
  const walked = await walk(b, t);

  // Six weeks later: 8 new pages of Tests, the old ones pushed back behind them.
  const fresh = Array.from({ length: 8 }, (_, p) => [fixture(`N${p}`, 'Q', 'S', `2/${20 - p * 2}/2027`)]);
  const old = [pages['3:0'], pages['3:-1']];
  pages = Object.fromEntries([...fresh, ...old].map((rows, i) => [`3:${-i}`, rows]));
  for (const k of Object.keys(pages)) if (k !== '3:-8' && k !== '3:-9') for (const r of pages[k] as any[]) cards[r.mf] = () => Response.json(CARD_1950);

  for (let i = 1; i <= 4; i++) {
    t.mock.timers.setTime(walked + 42 * DAY + i * 5 * 60_000);
    await b.alarm();
  }
  const listed = sql.exec("SELECT COUNT(*) AS n FROM matches WHERE key LIKE 'N%'").one().n;
  assert.equal(listed, 8);
  assert.equal(sql.exec("SELECT v FROM meta WHERE k = 'up:3'").toArray().length, 0, 'the pass finished');
});

test('an empty page in upkeep is a fault: the pass resumes there and its mark stays put', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b, sql } = builder();
  const walked = await walk(b, t);
  const mark = () => sql.exec("SELECT v FROM meta WHERE k = 'mark:3'").one().v;
  const before = mark();

  pages['3:0'] = [fixture('N1', 'Q', 'S', '2/1/2027')];
  pages['3:-1'] = [];
  t.mock.timers.setTime(walked + 42 * DAY);
  await b.alarm();
  assert.equal(mark(), before);
  assert.equal(sql.exec("SELECT v FROM meta WHERE k = 'up:3'").one().v, '0');
  assert.match((await ask(b, '/status')).lastError, /empty page -1 in upkeep/);
});

test('a published year stays listed while a new match in it waits for its card', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { b } = builder();
  const walked = await walk(b, t);
  assert.ok((await ask(b, '/years')).years[3].includes(2026));

  pages['3:0'].push(fixture('T9', 'Q', 'S', '12/21/2026'));
  cards.T9 = () => new Response('busy', { status: 503 });
  t.mock.timers.setTime(walked + 60 * 60_000);
  await b.alarm();
  const { years } = await ask(b, '/years');
  assert.ok(years[3].includes(2026) && years[-1].includes(2026));
  assert.equal((await ask(b, '/year?format=3&year=2026&type=0&page=1')).batting[0].matches, 1);
});

test('a rivalry lists every meeting with play, newest first, and ranks the players between the sides', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  pages['3:0'][0] = fixture('T1', 'Q', 'S', '12/1/2026', { result: 'Australia won by 28 runs' });
  pages['3:-1'][1] = fixture('T2', 'S', 'Q', '11/25/2025', { result: 'England won by an innings and 5 runs' });
  pages['1:-1'].push(fixture('O2', 'Q', 'S', '10/1/2025', { ft: 1, fo: 'ODI', result: 'No result' }));
  cards.O2 = () => Response.json([{ b: ['A'], c: 'Q' }]);
  const { b } = builder();
  await walk(b, t);

  const r = await ask(b, '/rivalry?a=S&b=Q');
  assert.deepEqual(r.meetings.map((m: { key: string }) => m.key), ['T1', 'T2', 'O1', 'I1'], 'the abandoned ODI and the warm-up are left out');
  assert.deepEqual([r.meetings[0].result, r.meetings[2].result], ['Australia won by 28 runs', null]);
  assert.equal(r.meetings[1].t1, 'S');
  assert.equal(r.results, true);
  assert.deepEqual(Object.keys(r.leaders).sort(), ['-1', '1', '2', '3']);
  assert.equal(r.leaders[3].batting[0].player, 'MZH');
  assert.equal(r.leaders[3].batting[0].matches, 2);
  // Two Tests at 7 wickets, and 5 in each one-day card's first two innings.
  assert.deepEqual([r.leaders[-1].bowling[0].player, r.leaders[-1].bowling[0].wickets], ['BCN', 24]);
  assert.ok(r.leaders[3].batting.length <= 5);
  assert.deepEqual((await ask(b, '/rivalry?a=Q&b=1MB')).meetings, [], 'only a no-play warm-up between them');

  const one = await ask(b, '/rivalry?a=S&b=Q&p=BCN');
  assert.equal(one.leaders, undefined, 'one player asked for: their part, not the leaders');
  assert.equal(one.player.key, 'BCN');
  assert.equal(one.player.totals[-1].bowling.wickets, 24);
  assert.equal(one.player.totals[3].bowling.matches, 2);
  const ts = one.player.matches.map((m: { t: number }) => m.t);
  assert.deepEqual(ts, [...ts].sort((x, y) => y - x), 'newest first');
  assert.equal(one.player.matches.reduce((n: number, m: { wickets: number }) => n + m.wickets, 0), 24);
  const none = await ask(b, '/rivalry?a=S&b=Q&p=ZZZ');
  assert.deepEqual([none.player.totals, none.player.matches], [{}, []], 'never played them');
});

test('asking again reads nothing more from the store until its next run', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const sql = new Sql();
  const { b } = builder(sql);
  await walk(b, t);
  let reads = 0;
  const exec = sql.exec.bind(sql);
  sql.exec = (query: string, ...bindings: unknown[]) => {
    if (/FROM (matches|lists)/.test(query)) reads += 1;
    return exec(query, ...bindings);
  };

  const first = await ask(b, '/rivalry?a=S&b=Q');
  assert.ok(first.meetings.length > 0);
  assert.equal(reads, 2, 'the pair and the years');
  for (const p of ['BCN', 'ZZZ', 'A1', 'A2']) await ask(b, `/rivalry?a=Q&b=S&p=${p}`);
  assert.deepEqual(await ask(b, '/rivalry?a=S&b=Q'), first);
  await ask(b, '/years');
  assert.equal(reads, 2);

  await b.alarm();
  reads = 0;
  await ask(b, '/rivalry?a=S&b=Q');
  assert.equal(reads, 2, 'read anew after a run');
});

test("requests past the day's rows are refused, over restarts too, and answered again the next day", async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const sql = new Sql();
  await walk(builder(sql).b, t);
  const status = async (b: RecordsBuilder, path: string) => (await b.fetch(new Request(`https://records${path}`))).status;
  const day = new Date(Date.now()).toISOString().slice(0, 10);

  // An answer that costs many rows leaves its mark for the next instance.
  const exec = sql.exec.bind(sql);
  sql.exec = (query: string, ...bindings: unknown[]) => ({ ...exec(query, ...bindings), rowsRead: 500 });
  await ask(builder(sql).b, '/rivalry?a=S&b=Q');
  assert.ok(Number(String(exec("SELECT v FROM meta WHERE k = 'reads'").one().v).split(':')[1]) >= 1_000);

  exec("UPDATE meta SET v = ? WHERE k = 'reads'", `${day}:${READS_PER_DAY}`);
  const { b } = builder(sql);
  for (const path of ['/rivalry?a=S&b=Q', '/years', '/status', '/year?format=3&year=1950&type=0&page=1']) assert.equal(await status(b, path), 503, path);
  assert.equal(await status(b, '/kick'), 200, 'the schedule is still looked after');
  t.mock.timers.tick(DAY);
  assert.equal(await status(b, '/rivalry?a=S&b=Q'), 200);
});

test('a store from before results gets them from one more read of each list, then says so', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  // The v1 store: no result column, no schema mark.
  const sql = new Sql();
  sql.exec(`
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE matches (
      year INTEGER, format INTEGER, key TEXT, t INTEGER, t1 TEXT, t2 TEXT,
      state INTEGER DEFAULT 0, tries INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0, data TEXT,
      PRIMARY KEY (year, format, key)) WITHOUT ROWID;
  `);
  const old = Date.parse('11/25/2025');
  sql.exec("INSERT INTO matches (year, format, key, t, t1, t2, state, data) VALUES (2025, 3, 'T2', ?, 'Q', 'S', 1, ?)", old, packMatch(readCard(CARD_1950, ['Q', 'S'])!));
  for (const f of [3, 1, 2]) sql.exec("INSERT INTO meta (k, v) VALUES (?, '1')", `walked:${f}`);
  sql.exec("INSERT INTO meta (k, v) VALUES ('reach:3', ?), ('upkeep_at:3', ?), ('upkeep_at:1', ?), ('upkeep_at:2', ?)", String(old), String(NOW + DAY), String(NOW + DAY), String(NOW + DAY));
  pages['3:-1'][1] = fixture('T2', 'Q', 'S', '11/25/2025', { result: 'Australia won by 6 wickets' });

  const { b } = builder(sql);
  assert.equal(sql.exec("SELECT v FROM meta WHERE k = 'schema'").one().v, '3');
  assert.equal((await ask(b, '/rivalry?a=Q&b=S')).results, false);
  assert.equal((await ask(b, '/status')).results.filling.length, 3);

  await walk(b, t);
  assert.equal(sql.exec("SELECT result FROM matches WHERE key = 'T2'").one().result, 'Australia won by 6 wickets');
  assert.ok(calls.includes('page 3 -2'), 'read past the oldest match to the end');
  const status = await ask(b, '/status');
  assert.deepEqual(status.results.filling, []);
  const r = await ask(b, '/rivalry?a=Q&b=S');
  assert.equal(r.results, true);
  assert.equal(r.meetings.find((m: { key: string }) => m.key === 'T2').result, 'Australia won by 6 wickets');

  // A second start finds the column and the mark, and reads nothing again.
  builder(sql);
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM meta WHERE k LIKE 'fill:%'").one().n, 0);
});

test('a page with rows clears the results pass’s count of empty pages', () => {
  const { b, sql } = builder();
  const f = b as unknown as { filled: (format: number, page: number, rows: unknown[], now: number, touched: Set<string>) => boolean };
  sql.exec("INSERT INTO meta (k, v) VALUES ('fill:3', '-5'), ('reach:3', '0')");
  const empty = (at: number) => f.filled(3, -5, [], at, new Set());
  const filling = () => sql.exec("SELECT COUNT(*) AS n FROM meta WHERE k = 'fill:3'").one().n === 1;
  const gap = 31 * 60_000;
  empty(NOW);
  empty(NOW + gap);
  const full = (page: number, at: number) => f.filled(3, page, [fixture('T9', 'Q', 'S', '11/25/2025')], at, new Set());
  full(-5, NOW + gap + 1);
  assert.equal(sql.exec("SELECT v FROM meta WHERE k = 'fill_empties:3'").one().v, '2', 'the same page again is no progress');
  full(-6, NOW + 2 * gap);
  empty(NOW + 3 * gap);
  empty(NOW + 4 * gap);
  assert.ok(filling(), 'two empties since the last full page are not the end');
  empty(NOW + 5 * gap);
  assert.ok(!filling(), 'three in a row are');
});

test('a fresh store needs no results pass', () => {
  const { sql } = builder();
  assert.equal(sql.exec("SELECT COUNT(*) AS n FROM meta WHERE k LIKE 'fill:%'").one().n, 0);
});

test('rivalry leaders: runs then fewer innings, wickets then fewer runs, five at most', () => {
  const none = { inns: 0, notOuts: 0, runs: 0, balls: 0, ballsRuns: 0, fours: 0, sixes: 0, high: 0, highNotOut: false, hundreds: 0, fifties: 0,
    bowlInns: 0, bowlBalls: 0, bowlRuns: 0, wickets: 0, maidens: 0, fiveWickets: 0, bestWickets: 0, bestRuns: 0 };
  const p = (player: string, x: Partial<PlayerMatch>): PlayerMatch => ({ ...none, player, team: 'Q', ...x });
  const lines = [
    p('A', { inns: 2, runs: 50, high: 30 }), p('B', { inns: 1, runs: 50, high: 50, fifties: 1 }),
    ...['C', 'D', 'E', 'F'].map((k, i) => p(k, { inns: 1, runs: 10 + i, high: 10 + i })),
    p('G', { bowlInns: 1, bowlBalls: 60, bowlRuns: 40, wickets: 3, bestWickets: 3, bestRuns: 40 }),
    p('H', { bowlInns: 1, bowlBalls: 60, bowlRuns: 20, wickets: 3, bestWickets: 3, bestRuns: 20 }),
  ];
  const r = rankRivalry([
    { key: 'M2', format: 1, t: 2, t1: 'Q', t2: 'S', result: 'x', lines: null },
    { key: 'M1', format: 3, t: 1, t1: 'Q', t2: 'S', result: null, lines },
  ]);
  assert.deepEqual(r.meetings.map((m) => m.key), ['M2', 'M1']);
  assert.ok(!('lines' in r.meetings[0]));
  assert.deepEqual(r.leaders[3].batting.map((x) => x.player), ['B', 'A', 'F', 'E', 'D']);
  assert.deepEqual(r.leaders[3].bowling.map((x) => x.player), ['H', 'G']);
  assert.equal(r.leaders[1], undefined, 'no card in yet: no leaders for that format');
  assert.deepEqual(r.leaders[-1], r.leaders[3]);
});
