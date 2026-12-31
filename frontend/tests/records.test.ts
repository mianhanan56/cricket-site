import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { getApiRecords, getRecordYears, type RecordFormat } from '../lib/api';
import { parsePeriod, periodIn, RECORD_FORMATS, RECORD_KINDS, RECORD_TEAMS, recordCells, recordsPath, recordsTitle, recordTeamBySlug } from '../lib/records';
import { searchRecords } from '../lib/recordSearch';

const urls: string[] = [];

function serve(records: unknown, mapping: unknown | null) {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (url.includes('/mapping')) {
      return mapping === null ? new Response('{}', { status: 502 }) : Response.json(mapping);
    }
    return Response.json(records);
  });
}

afterEach(() => {
  mock.restoreAll();
  urls.length = 0;
});

const bat = (player: string, runs: number) => ({
  player,
  team: 'O',
  matches: 200,
  innings: 329,
  runs,
  highScore: 248,
  average: 53.79,
  strikeRate: null,
  hundreds: 51,
  fifties: 68,
  fours: 2058,
  sixes: 69,
});

it('ranks a later page after the ones before it and names the players', async () => {
  serve(
    { batting: Array.from({ length: 10 }, (_, i) => bat(`RB${i}`, 9000 - i)), bowling: [] },
    { players: [{ key: 'RB0', name: 'Sachin Tendulkar' }], teams: [{ key: 'O', name: 'India', shortName: 'IND' }] }
  );
  const page = await getApiRecords('RUNS', 'test', 2);
  assert.equal(page.rows[0].rank, 11);
  assert.equal(page.rows[0].playerName, 'Sachin Tendulkar');
  assert.equal(page.rows[0].team.shortName, 'IND');
  assert.equal(page.rows[0].value, 9000);
  assert.equal(page.hasMore, true);
  assert.match(urls[0], /\/records\/top\?type=0&format=3&page=2$/);
});

it('reads the bowling list for wickets and stops at the last page', async () => {
  serve(
    {
      batting: [],
      bowling: [{ player: 'RW1', team: 'T', matches: 133, wickets: 800, average: 22.73, strikeRate: 55.12, economy: 2.48, fiveWickets: 67 }],
    },
    {}
  );
  const page = await getApiRecords('WICKETS', 'all', 1);
  assert.equal(page.rows[0].value, 800);
  assert.equal(page.rows[0].batting, null);
  assert.equal(page.hasMore, false);
  assert.deepEqual(recordCells(page.rows[0]), { Mat: '133', Wkts: '800', Avg: '22.73', Econ: '2.48', SR: '55.1', '5w': '67', BBI: '—' });
  assert.match(urls[0], /type=1&format=-1&page=1$/);
});

it('fails a server render when names cannot be read', async () => {
  serve({ batting: [bat('RY1', 100)] }, null);
  await assert.rejects(getApiRecords('RUNS', 'odi', 1));
});

it('in the browser shows the keys when names cannot be read, and a missing figure as a dash', async () => {
  Object.assign(globalThis, { window: {} });
  serve({ batting: [bat('RX9', 15921)] }, null);
  const page = await getApiRecords('HUNDREDS', 'odi', 1).finally(() => {
    delete (globalThis as { window?: unknown }).window;
  });
  assert.equal(page.rows[0].playerName, 'RX9');
  assert.equal(page.rows[0].value, 51);
  assert.equal(recordCells(page.rows[0]).SR, '—');
  assert.equal(recordCells(page.rows[0]).Runs, '15,921');
});

it('stops offering more at the hundredth player', async () => {
  serve({ batting: Array.from({ length: 10 }, (_, i) => bat(`RZ${i}`, 100 - i)) }, {});
  assert.equal((await getApiRecords('SIXES', 't20i', 10)).hasMore, false);
});

it('reads a calendar year from the year list, with unbeaten best scores and best bowling', async () => {
  serve({ batting: [{ ...bat('RJ1', 1556), highScore: 262, highScoreNotOut: true }] }, {});
  const page = await getApiRecords('RUNS', 'test', 1, {}, 2024);
  assert.match(urls[0], /\/records\/year\?type=0&format=3&page=1&year=2024$/);
  assert.equal(recordCells(page.rows[0]).HS, '262*');

  // T20 all-time is the Worker's own list; a T20 year comes from the year lists like any other.
  urls.length = 0;
  await getApiRecords('RUNS', 't20', 2);
  assert.match(urls[0], /\/records\/t20\?type=0&page=2$/);
  await getApiRecords('RUNS', 't20', 1, {}, 2026);
  assert.match(urls.find((u) => u.includes('/records/year'))!, /type=0&format=20&page=1&year=2026$/);

  serve({ bowling: [{ player: 'RB9', team: 'O', matches: 13, wickets: 71, bestBowling: '6/45', average: 14.92, strikeRate: 30.1, economy: 2.96, fiveWickets: 5 }] }, {});
  const wickets = await getApiRecords('WICKETS', 'test', 1, {}, 2024);
  assert.equal(recordCells(wickets.rows[0]).BBI, '6/45');
});

it('lists the finished years per format, newest first, and reads a period from its slug', async () => {
  serve({ years: { '-1': [2025, 2026], 3: [1950, 2026], 1: ['x', 2026], 2: null } }, {});
  assert.deepEqual(await getRecordYears(), {
    all: [2026, 2025], test: [2026, 1950], odi: [2026], t20i: [], t20: [], allTime: ['all', 'test', 'odi', 't20i'],
  });
  serve({ years: { 20: [2025, 2026] }, allTime: [20] }, {});
  const built = await getRecordYears();
  assert.deepEqual([built.t20, built.allTime.includes('t20')], [[2026, 2025], true]);

  assert.equal(parsePeriod('all-time'), 'all-time');
  assert.equal(parsePeriod('2009'), 2009);
  for (const bad of ['209', '20091', '1700', 'latest', '2009.5']) assert.equal(parsePeriod(bad), null, bad);
  assert.equal(recordsPath('test', 'most-runs', 2009), '/records/test/most-runs/2009');
});

it("asks for one team's list by key, and only all-time", async () => {
  serve({ batting: [bat('RY5', 100)] }, {});
  await getApiRecords('RUNS', 'test', 2, {}, 'all-time', 'U');
  assert.match(urls[0], /\/records\/team\?type=0&format=3&page=2&team=U$/);
});

it('gives every team its own slug and key, and titles its lists', () => {
  assert.equal(new Set(RECORD_TEAMS.map((t) => t.slug)).size, RECORD_TEAMS.length);
  assert.equal(new Set(RECORD_TEAMS.map((t) => t.key)).size, RECORD_TEAMS.length);
  const nz = recordTeamBySlug('new-zealand');
  assert.equal(nz?.key, 'R');
  assert.equal(recordsTitle(RECORD_KINDS[0], RECORD_FORMATS[1], 'all-time', nz), 'Most runs by New Zealand players in Tests');
  assert.equal(recordsTitle(RECORD_KINDS[0], RECORD_FORMATS[0], 'all-time', nz), 'Most runs by New Zealand players');
  assert.equal(recordsPath('test', 'most-runs', 'all-time', 'new-zealand'), '/records/test/most-runs/all-time/new-zealand');
});

const INTL_ALL_TIME: RecordFormat[] = ['all', 'test', 'odi', 't20i'];
const YEARS = { all: [2019], test: [2019], odi: [2019], t20i: [], t20: [], allTime: INTL_ALL_TIME };
const found = (q: string) => searchRecords(q, YEARS).map((e) => e.href.replace('/records/', ''));

it('finds record pages from the words people type', () => {
  assert.deepEqual(found('most sixes T20I'), ['t20i/most-sixes/all-time']);
  assert.deepEqual(found('centuries in tests'), ['test/most-hundreds/all-time']);
  assert.deepEqual(found('pakistan odi runs'), ['odi/most-runs/all-time/pakistan']);
  assert.deepEqual(found('most wickets for new zealand in odis'), ['odi/most-wickets/all-time/new-zealand']);
  assert.deepEqual(found('sa most fours test'), ['test/most-fours/all-time/south-africa']);
  assert.equal(found('records').length, 8);
  assert.equal(found('most runs').length, 4);
  assert.deepEqual(found('SCO wickets odi'), ['odi/most-wickets/all-time/scotland']);
  assert.deepEqual(found('test half centuries'), ['test/most-fifties/all-time']);
  assert.deepEqual(found('india half-century t20'), ['t20i/most-fifties/all-time/india']);
  assert.deepEqual(found('most test match runs'), ['test/most-runs/all-time']);
  assert.deepEqual(found('most one day wickets'), ['odi/most-wickets/all-time']);
  for (const q of ['highest wicket taker', 'most wicket takers', 'leading wicket taker']) assert.deepEqual(found(q), found('most wickets'), q);
  for (const q of ['leading run scorer', 'top batsman', 'top scorer', 'scorers', 'most runs by a player', 'highest run-scorers']) assert.deepEqual(found(q), found('most runs'), q);
});

it('keeps results on screen while the last word is typed', () => {
  for (const full of ['most wickets 2019', 'most sixes', 'most runs for pakistan', 'most fours test', 'most runs south africa', 'most half centuries', 'most one day wickets', 'most test match runs'])
    for (let n = 'most '.length; n <= full.length; n++) assert.ok(found(full.slice(0, n)).length, full.slice(0, n));
  for (const q of ['leading run sco', 'leading run score', 'highest wicket ta']) assert.ok(found(q).length, q);
  assert.ok(found('pakistan ru').every((h) => h.includes('most-runs') && h.endsWith('/pakistan')));
  assert.deepEqual(found('most runs fo'), found('most runs'));
});

it('names the year in the label, which is all a recent search keeps', () => {
  assert.equal(searchRecords('most test wickets 2019', YEARS)[0].label, 'Most wickets in Tests, 2019');
  assert.equal(searchRecords('most test wickets 2019', YEARS)[0].sub, 'Tests · 2019');
});

it('offers only pages that exist', () => {
  assert.deepEqual(found('most wickets 2019'), ['all', 'test', 'odi'].map((f) => `${f}/most-wickets/2019`));
  assert.deepEqual(found('most wickets 1901'), []);
  assert.deepEqual(searchRecords('most wickets 2019', undefined), []);
  assert.deepEqual(found('scotland test runs'), []);
  assert.deepEqual(found('pakistan test runs 2019'), ['test/most-runs/all-time/pakistan']);
});

it('offers T20 once it has a list, a year until its all-time list is built', () => {
  assert.deepEqual(found('most sixes t20s'), [], 'nothing built yet');
  const building = { ...YEARS, t20: [2026] };
  assert.deepEqual(searchRecords('most sixes t20s', building).map((e) => e.href), ['/records/t20/most-sixes/2026']);
  const built = { ...building, allTime: [...INTL_ALL_TIME, 't20' as const] };
  assert.deepEqual(searchRecords('most sixes t20s', built).map((e) => e.href), ['/records/t20/most-sixes/all-time']);
  assert.deepEqual(searchRecords('most sixes t20', built).map((e) => e.href), ['/records/t20i/most-sixes/all-time', '/records/t20/most-sixes/all-time']);
  assert.deepEqual(searchRecords('india runs t20s', built), [], 'no team lists in T20');
  assert.equal(searchRecords('most sixes t20s', built)[0].label, 'Most sixes in T20 cricket');
});

it('leaves names and matches alone', () => {
  for (const q of ['', 'pakistan', 'india test', 'babar azam', 'ru', 'fo', '2019', 'most runs babar', 'best', 'score', 'live scores', 'bowling figures pakistan', 'most matches', 'half']) assert.deepEqual(found(q), [], q);
});

it('reads single-innings lists a row an innings, with the match it was made in', async () => {
  const innings = { player: 'RZ1', team: 'Q', opponent: 'U', match: 'A5L', nth: 1, format: 3, date: '2019-11-29', runs: 335, notOut: true, balls: null, fours: null, sixes: null };
  serve({ innings: [innings, { ...innings, nth: 2 }, { ...innings, match: 'M2', format: 1, runs: 100, notOut: false, balls: 80, fours: 9, sixes: 2 }] }, {});
  const page = await getApiRecords('HIGH_SCORES', 'all', 1, {}, 2019);
  assert.match(urls[0], /\/records\/year\?type=7&format=-1&page=1&year=2019$/);
  assert.deepEqual(page.rows.map((r) => [r.figure, r.innings?.matchKey, r.innings?.format]), [['335*', 'A5L', 'test'], ['335*', 'A5L', 'test'], ['100', 'M2', 'odi']]);
  assert.equal(new Set(page.rows.map((r) => r.id)).size, 3, 'two alike in one match are two rows');
  const [test, , odi] = page.rows.map(recordCells);
  assert.deepEqual([test.Format, test.Balls, test.SR, test.Date], ['Test', '—', '—', '29 Nov 2019']);
  assert.deepEqual([odi.Balls, odi.SR, odi['6s']], ['80', '125.00', '2']);

  serve({ figures: [{ ...innings, format: 1, wickets: 6, runs: 14, balls: 58 }] }, {});
  const [best] = (await getApiRecords('BEST_BOWLING', 'odi', 1, {}, 2019)).rows;
  assert.equal(best.figure, '6/14');
  assert.deepEqual([recordCells(best).Overs, recordCells(best).Econ], ['9.4', '1.45']);
});

it('moves a year-only list to the newest year the format has', () => {
  assert.equal(periodIn([2025, 2019], '2019', true), '2019');
  assert.equal(periodIn([2025, 2019], '1990', true), '2025');
  assert.equal(periodIn([2025, 2019], 'all-time', true), '2025');
  assert.equal(periodIn([2025, 2019], '1990'), 'all-time');
});

it('finds the highest scores and best bowling of a year, the newest when none is named', () => {
  assert.deepEqual(found('highest score test 2019'), ['test/highest-scores/2019']);
  assert.deepEqual(found('highest individual scores odi'), ['odi/highest-scores/2019']);
  assert.deepEqual(found('best bowling figures 2019'), ['all', 'test', 'odi'].map((f) => `${f}/best-bowling/2019`));
  for (const q of ['highest test score', 'highest test scores 2019', 'top individual test score', 'highest score in an innings in tests', 'most runs in an innings test', 'most test runs in one innings'])
    assert.deepEqual(found(q), ['test/highest-scores/2019'], q);
  for (const q of ['best odi bowling figures', 'best one day bowling', 'best bowling figures in an innings odi', 'most wickets in an innings odi'])
    assert.deepEqual(found(q), ['odi/best-bowling/2019'], q);
  for (let n = 'best bo'.length; n <= 'best bowling figures'.length; n++) assert.ok(found('best bowling figures'.slice(0, n)).length, String(n));
  assert.ok(found('highest individual').length);
  assert.deepEqual(searchRecords('highest score', undefined), []);
  assert.deepEqual(found('highest wicket taker'), found('most wickets'));
});
