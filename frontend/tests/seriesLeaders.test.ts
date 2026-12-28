import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SeriesLeaderKind, SeriesLeaders } from '../types';
import { leadersBehind, totalsBehind } from '../lib/api';
import type { PlayerTotals } from '../lib/api/statTables';

const board = (fours: number | null, values: Partial<Record<SeriesLeaderKind, string>>): SeriesLeaders => ({
  fours,
  sixes: 11,
  leaders: Object.entries(values).map(([kind, value]) => ({
    kind: kind as SeriesLeaderKind, label: kind, value, playerName: 'P', playerImage: null,
    team: { id: 'P', name: 'P', shortName: 'P', country: 'P' }, innings: 2, support: null,
  })),
});

describe('leadersBehind', () => {
  const held = board(259, { RUNS: '240', WICKETS: '13', STRIKE_RATE: '95.88' });

  it('spots a running count that went down', () => {
    assert.equal(leadersBehind(board(258, { RUNS: '240', WICKETS: '13' }), held), true);
    assert.equal(leadersBehind(board(259, { RUNS: '236', WICKETS: '13' }), held), true);
  });

  it('lets a rate fall, and takes figures that are equal or up', () => {
    assert.equal(leadersBehind(board(259, { RUNS: '240', WICKETS: '13', STRIKE_RATE: '90.10' }), held), false);
    assert.equal(leadersBehind(board(260, { RUNS: '244', WICKETS: '14' }), held), false);
    assert.equal(leadersBehind(held, board(null, {})), false);
  });
});

describe('totalsBehind', () => {
  const totals = (balls: number, runs: number, wickets: number) => ({
    matchesCounted: 1,
    players: [{ bat: { runs }, bowl: { balls, wickets } } as PlayerTotals],
  });

  it('compares balls, then runs, then wickets', () => {
    assert.equal(totalsBehind(totals(299, 204, 2), totals(300, 204, 2)), true);
    assert.equal(totalsBehind(totals(300, 208, 2), totals(300, 208, 3)), true);
    assert.equal(totalsBehind(totals(301, 208, 2), totals(300, 208, 3)), false);
    assert.equal(totalsBehind(totals(300, 208, 3), totals(300, 208, 3)), false);
  });
});
