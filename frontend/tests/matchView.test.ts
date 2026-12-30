import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InningsScore, Match } from '../types';
import { equationOf, seedOf, type MatchFigures, type MatchView, type SentEquation } from '../lib/matchView';
import { wormsAt, type InningsWorm } from '../lib/momentum';

const match = { homeTeam: { id: 'H' }, awayTeam: { id: 'A' } } as unknown as Match;
const innings = [{ teamId: 'H', runs: 200 }, { teamId: 'A', runs: 50 }] as unknown as InningsScore[];
const sent = { at: 1, battingId: 'A', progress: 0.3, target: 201 } as unknown as SentEquation;

describe('the equation the Worker sends', () => {
  it('gets its innings and sides back', () => {
    const eq = equationOf(match, innings, sent)!;
    assert.equal(eq.innings, innings[1]);
    assert.deepEqual([eq.battingTeam.id, eq.bowlingTeam.id, eq.target], ['A', 'H', 201]);
    assert.ok(!('at' in eq) && !('progress' in eq));
  });

  it('is nothing without its innings', () => {
    assert.equal(equationOf(match, innings.slice(0, 1), sent), null);
    assert.equal(equationOf(match, innings, null), null);
  });
});

it('a page carries the newest balls of a live match only', () => {
  const view = { balls: [{ id: '1' }], events: [{}], overs: [{}], notes: [{}], figures: {} as MatchFigures } as unknown as MatchView;
  assert.deepEqual([seedOf(view).balls.length, seedOf(view).events.length], [1, 0]);
  assert.equal(seedOf({ ...view, figures: null }).balls.length, 0);
});

describe('worms brought up to the card', () => {
  const worm = {
    index: 0,
    teamShortName: 'HOM',
    runs: 40,
    wickets: 1,
    balls: 30,
    fall: [],
    bars: [],
    points: [
      { balls: 0, runs: 0, source: 'start' },
      { balls: 24, runs: 33, source: 'over' },
      { balls: 30, runs: 40, source: 'now' },
    ],
    current: true,
  } as unknown as InningsWorm;
  const card = (overs: number, runs: number) => [{ overs, runs, wickets: 2, phase: 'CURRENT' }] as unknown as InningsScore[];

  it('move their end to the score now', () => {
    const [now] = wormsAt([worm], card(5.3, 48));
    assert.deepEqual([now.runs, now.wickets, now.balls], [48, 2, 33]);
    assert.deepEqual(now.points.map((p) => p.balls), [0, 24, 33]);
  });

  it('stay as read when the card is behind them or lacks the innings', () => {
    assert.equal(wormsAt([worm], card(4.5, 39))[0], worm);
    assert.equal(wormsAt([worm], [])[0], worm);
  });
});
