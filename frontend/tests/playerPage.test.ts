import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { PlayerFormEntry, PlayerProfile } from '../types';
import { getApiPlayerPage, getApiPlayerSeriesPage } from '../lib/api';
import { profileBehind } from '../lib/playerForm';
import { battingSummary } from '../lib/playerSeries';

const DAY = 86_400_000;
const row = (matchKey: string, matchNumber: string, inningsOfMatch: number, runs: number, startTime: number) => ({
  matchKey, matchNumber, inningsOfMatch, runs, balls: runs, dismissed: 1, opponentKey: 'P', startTime, formatName: 'Test',
});
const INNINGS = [row('M2', '2', 1, 46, 9 * DAY), row('M1', '1', 2, 148, 5 * DAY), row('M1', '1', 1, 19, 5 * DAY), row('W', 'Tour', 1, 15, DAY), row('W', 'Tour', 2, 24, DAY)];

function stub(lists = true) {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.includes('/player/overview')
      ? { profile: { info: { fullName: 'Joe Root' }, career: {} }, recentForm: { batting: INNINGS, bowling: [] } }
      : url.includes('/player/matches')
        ? !lists ? null : url.includes('bb=1')
          ? [{ seriesKey: 'S1', competition: '1', teamKey: 'S', startDate: DAY, endDate: 20 * DAY, formats: [{ format: 3, innings: INNINGS }] }]
          : []
        : {};
    return new Response(JSON.stringify(body), { status: body ? 200 : 502, headers: { 'content-type': 'application/json' } });
  });
}

describe("a tour's practice matches on a player", () => {
  it('are in neither the series record nor the recent form', async (t) => {
    t.after(() => mock.restoreAll());
    stub();
    const page = await getApiPlayerSeriesPage('EX', { format: 0, discipline: 'batting', page: 0 });
    const { runs, innings, matches } = battingSummary(page.series[0].formats[0].innings);
    assert.deepEqual({ runs, innings, matches }, { runs: 213, innings: 3, matches: 2 });

    const profile = await getApiPlayerPage('EX');
    assert.deepEqual(profile?.recentBatting.map((e) => e.matchId), ['M2', 'M1', 'M1']);
  });

  it('leave recent form out of a render that could not tell them apart', async (t) => {
    t.after(() => mock.restoreAll());
    stub(false);
    const profile = await getApiPlayerPage('EX');
    assert.equal(profile?.name, 'Joe Root');
    assert.deepEqual(profile?.recentBatting, []);
  });
});

describe('profileBehind', () => {
  const entry = (matchId: string, day: number) => ({ matchId, date: new Date(day * DAY).toISOString() }) as PlayerFormEntry;
  const profile = (...recentBatting: PlayerFormEntry[]) => ({ recentBatting, recentBowling: [] }) as unknown as PlayerProfile;

  it('spots a copy that misses the latest match or innings', () => {
    const held = profile(entry('M2', 9), entry('M2', 9), entry('M1', 5));
    assert.equal(profileBehind(profile(entry('M1', 5)), held), true);
    assert.equal(profileBehind(profile(entry('M2', 9), entry('M1', 5)), held), true);
    assert.equal(profileBehind(held, held), false);
    assert.equal(profileBehind(profile(entry('M3', 12)), held), false);
  });
});
