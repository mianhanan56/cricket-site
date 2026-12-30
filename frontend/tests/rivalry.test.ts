import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { Team } from '../types';
import {
  getApiPlayerVersus,
  getApiRivalry,
  type Rivalry,
  type RivalryFormat,
  type RivalryMeeting,
} from '../lib/api/rivalry';
import { isRejectedRequest } from '../lib/api';
import {
  defaultRivalryFormat,
  meetingMark,
  meetingsIn,
  pickedRivalryFormat,
  recordOf,
  recordTitle,
  rivalryFormats,
  scopeOf,
} from '../lib/rivalry';

const team = (id: string, name: string, shortName: string): Team => ({
  id,
  name,
  shortName,
  country: name,
  logo: null,
});
const AUS = team('Q', 'Australia', 'AUS');
const ENG = team('S', 'England', 'ENG');

let n = 0;
const meet = (format: RivalryFormat, result: string | null, winnerKey: string | null = null): RivalryMeeting => ({
  key: `M${n++}`,
  format,
  date: '2025-01-01T00:00:00.000Z',
  result,
  winnerKey,
});

const rivalry = (meetings: RivalryMeeting[]): Rivalry => ({
  teams: [AUS, ENG],
  meetings,
  leaders: {},
  resultsReady: true,
});

describe('team rivalry', () => {
  const r = rivalry([
    meet('ODI', 'Australia won by 5 wickets', 'Q'),
    meet('ODI', 'England won by 20 runs', 'S'),
    meet('ODI', 'No result'),
    meet('Test', 'Match drawn'),
    meet('Test', 'Australia won by an innings and 12 runs', 'Q'),
    meet('T20I', null),
  ]);

  it('offers the formats they met in, Test first, and opens on the one they met in most', () => {
    assert.deepEqual(rivalryFormats(r), ['Test', 'ODI', 'T20I']);
    assert.equal(defaultRivalryFormat(r), 'ODI');
    assert.equal(defaultRivalryFormat(rivalry([meet('ODI', null), meet('Test', null)])), 'Test', 'a tie goes to Test');
    assert.equal(defaultRivalryFormat(rivalry([])), null);
  });

  it('reads the format slug: all, one they met in, or the default', () => {
    assert.equal(pickedRivalryFormat(r, 'all'), null);
    assert.equal(pickedRivalryFormat(r, 'test'), 'Test');
    assert.equal(pickedRivalryFormat(r, ''), 'ODI');
    assert.equal(pickedRivalryFormat(rivalry([meet('ODI', null)]), 'test'), 'ODI', 'never met in Tests');
    assert.equal(scopeOf(null), 'all');
    assert.equal(scopeOf('T20I'), 't20i');
  });

  it('counts wins either side, draws and results it cannot read', () => {
    assert.deepEqual(recordOf(r.meetings, ['Q', 'S']), { played: 6, wins: [2, 1], drawn: 2, unresolved: 1 });
    assert.deepEqual(recordOf(meetingsIn(r, 'ODI'), ['S', 'Q']), { played: 3, wins: [1, 1], drawn: 1, unresolved: 0 });
    const odd = recordOf([meet('ODI', 'Aus XI won by 3 runs')], ['Q', 'S']);
    assert.deepEqual([odd.wins, odd.unresolved], [[0, 0], 1], 'a name neither side goes by is never guessed');
  });

  it('says a Test record starts in 1950', () => {
    assert.equal(recordTitle('Test', meetingsIn(r, 'Test')), 'Tests since 1950');
    assert.equal(recordTitle(null, r.meetings), 'All formats since 1950');
    assert.equal(recordTitle('ODI', meetingsIn(r, 'ODI')), 'ODIs');
    assert.equal(recordTitle(null, meetingsIn(r, 'T20I')), 'All formats', 'no Tests among them');
  });

  it('marks each meeting with the winner or the kind of no-win', () => {
    assert.deepEqual(
      r.meetings.map((m) => meetingMark(m, r.teams)),
      ['AUS', 'ENG', 'NR', 'Draw', 'AUS', '—']
    );
    assert.equal(meetingMark(meet('ODI', 'Match tied'), r.teams), 'Tie');
  });
});

describe('getApiRivalry', () => {
  // Keys unique to each case: the name cache outlives a test.
  function stub(mapping: { status: number; body: unknown }) {
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const hit = url.includes('/mapping')
        ? mapping
        : {
            status: 200,
            body: {
              meetings: [{ key: 'M1', format: 3, t: Date.UTC(2025, 0, 3), result: 'Rivalry One won by 6 wickets' }],
            },
          };
      return new Response(JSON.stringify(hit.body), {
        status: hit.status,
        headers: { 'content-type': 'application/json' },
      });
    });
  }

  it('reads the winner off the sides’ names', async (t) => {
    t.after(() => mock.restoreAll());
    const teams = [
      { key: 'RV1', name: 'Rivalry One', shortName: 'RV1' },
      { key: 'RV2', name: 'Rivalry Two', shortName: 'RV2' },
    ];
    stub({ status: 200, body: { teams } });
    const r = await getApiRivalry('RV1', 'RV2');
    assert.equal(r.meetings[0].winnerKey, 'RV1');
    assert.equal(r.resultsReady, true);
  });

  it('a failed name read is an error, never a rejected request or a 0–0', async (t) => {
    t.after(() => mock.restoreAll());
    stub({ status: 500, body: {} });
    await assert.rejects(getApiRivalry('RV3', 'RV4'), (err) => !isRejectedRequest(err));
  });

  it('a name read without one side is an error too', async (t) => {
    t.after(() => mock.restoreAll());
    stub({ status: 200, body: { teams: [{ key: 'RV5', name: 'Rivalry Five', shortName: 'RV5' }] } });
    await assert.rejects(getApiRivalry('RV5', 'RV6'), /a side is missing/);
  });
});

describe('getApiPlayerVersus', () => {
  const teams = [
    { key: 'PV1', name: 'Versus One', shortName: 'PV1' },
    { key: 'PV2', name: 'Versus Two', shortName: 'PV2' },
  ];
  function stub(rivalry: unknown) {
    mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = url.includes('/mapping') ? { teams } : rivalry;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  }

  it('is null from a Worker that drops the player and sends the leaders', async (t) => {
    t.after(() => mock.restoreAll());
    stub({ meetings: [], leaders: {}, results: true });
    assert.equal(await getApiPlayerVersus('PV1', 'PV2', 'P1'), null);
  });

  it('reads the player’s totals and matches', async (t) => {
    t.after(() => mock.restoreAll());
    stub({
      meetings: [],
      results: true,
      player: {
        key: 'P1',
        totals: {
          3: {
            batting: { matches: 1, innings: 2, runs: 140, highScore: 101, average: 70, hundreds: 1 },
            bowling: null,
          },
          '-1': { batting: { matches: 1, innings: 2, runs: 140 }, bowling: null },
        },
        matches: [
          {
            key: 'M1',
            format: 3,
            t: Date.UTC(2025, 0, 3),
            result: 'Versus Two won by 4 wickets',
            innings: 2,
            runs: 140,
            bowlInnings: 1,
            bowlBalls: 27,
          },
        ],
      },
    });
    const v = await getApiPlayerVersus('PV1', 'PV2', 'P1');
    assert.ok(v);
    assert.deepEqual([v.teams[0].name, v.teams[1].name], ['Versus One', 'Versus Two']);
    assert.equal(v.totals.test?.batting?.runs, 140);
    assert.equal(v.totals.test?.bowling, null);
    assert.deepEqual([v.meetings[0].format, v.meetings[0].runs, v.meetings[0].winnerKey], ['Test', 140, 'PV2']);
    assert.equal(v.meetings[0].bowlBalls, 27);
  });
});
