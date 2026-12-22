import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { getApiRecords, getRecordYears } from '../lib/api';
import { parsePeriod, recordCells, recordsPath } from '../lib/records';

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

  serve({ bowling: [{ player: 'RB9', team: 'O', matches: 13, wickets: 71, bestBowling: '6/45', average: 14.92, strikeRate: 30.1, economy: 2.96, fiveWickets: 5 }] }, {});
  const wickets = await getApiRecords('WICKETS', 'test', 1, {}, 2024);
  assert.equal(recordCells(wickets.rows[0]).BBI, '6/45');
});

it('lists the finished years per format, newest first, and reads a period from its slug', async () => {
  serve({ years: { '-1': [2025, 2026], 3: [1950, 2026], 1: ['x', 2026], 2: null } }, {});
  assert.deepEqual(await getRecordYears(), { all: [2026, 2025], test: [2026, 1950], odi: [2026], t20i: [] });

  assert.equal(parsePeriod('all-time'), 'all-time');
  assert.equal(parsePeriod('2009'), 2009);
  for (const bad of ['209', '20091', '1700', 'latest', '2009.5']) assert.equal(parsePeriod(bad), null, bad);
  assert.equal(recordsPath('test', 'most-runs', 2009), '/records/test/most-runs/2009');
});
