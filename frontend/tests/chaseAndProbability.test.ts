import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inningsBallLimit } from '../lib/overs';
import { winProbability } from '../lib/winProbability';
import type { InningsScore, Match } from '../types';

const inn = (teamId: string, runs: number, wickets: number, overs: number): InningsScore =>
  ({ teamId, teamShortName: teamId, runs, wickets, overs }) as InningsScore;

const match = (note: Match['note'] = null): Match =>
  ({
    id: 'M', format: 'T20', status: 'LIVE', note, startTime: '2026-12-29T09:00:00Z',
    homeTeam: { id: 'A', name: 'A', shortName: 'A', country: 'A' },
    awayTeam: { id: 'B', name: 'B', shortName: 'B', country: 'B' },
  }) as unknown as Match;

const BREAK: Match['note'] = { label: 'Innings Break', kind: 'BREAK', paused: true, betweenInnings: true };

describe('the length of a chase', () => {
  const limit = (wickets: number, overs: number) => inningsBallLimit(inn('A', 140, wickets, overs), { format: 'T20', ballsLimit: undefined } as never);

  it('is the full allocation after nine down mid-over, which is a side all out a batter short', () => {
    assert.equal(limit(9, 17.3), 120);
    assert.equal(limit(10, 17.3), 120);
  });

  it('is what the first innings got when it ran out of overs', () => {
    assert.equal(limit(9, 18), 108);
    assert.equal(limit(6, 18), 108);
  });
});

describe('win probability once the first innings is over', () => {
  const home = (m: Match, ...i: InningsScore[]) => winProbability(m, i)?.homePct ?? -1;

  it('reads a side bowled out early on what it made, not on where its rate was heading', () => {
    // 110 all out in 12 overs is well short of par, though its rate points at 183.
    assert.equal(home(match(), inn('A', 110, 10, 12)), 29);
  });

  it('does not mark a side down at the break for wickets it lost getting a par score', () => {
    assert.equal(home(match(BREAK), inn('A', 170, 9, 20)), 50);
    assert.equal(home(match(BREAK), inn('A', 170, 3, 20)), 50);
  });

  it('reads the same with the second innings already listed at 0/0', () => {
    for (const first of [inn('A', 170, 6, 20), inn('A', 120, 10, 17.2), inn('A', 90, 10, 14)]) {
      assert.equal(home(match(), first, inn('B', 0, 0, 0)), home(match(BREAK), first));
    }
    assert.equal(home(match(), inn('A', 170, 6, 20), inn('B', 0, 0, 0)), 50);
  });

  it('does not swing on the first dot ball of the chase, and follows the chase once it settles', () => {
    const first = inn('A', 170, 6, 20);
    assert.ok(Math.abs(home(match(), first, inn('B', 0, 0, 0.1)) - 50) <= 3);
    assert.ok(home(match(), first, inn('B', 20, 4, 8)) > 80);
    assert.ok(home(match(), first, inn('B', 90, 1, 8)) < 25);
    assert.equal(home(match(), first, inn('B', 171, 1, 8)), 1);
  });

  it('rates a target revised at the break, so the first ball of the chase does not move it', () => {
    const revised = { target: 90, balls: 48 };
    const at = (overs: number) => winProbability(match(), [inn('A', 170, 6, 20), inn('B', 0, 0, overs)], revised)?.homePct ?? -1;
    assert.ok(at(0) > 65);
    assert.ok(Math.abs(at(0) - at(0.1)) <= 3);
  });

  it('still weighs wickets in hand while the side is batting', () => {
    assert.ok(home(match(), inn('A', 85, 2, 10)) > home(match(), inn('A', 85, 8, 10)));
  });
});
