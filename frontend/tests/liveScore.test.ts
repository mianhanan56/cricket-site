import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InningsScore, Match, Team } from '../types';
import { cardBehind, keepNewest, leftBehind } from '../lib/liveScore';

const team = (id: string): Team => ({ id, name: id, shortName: id, country: id });
const inn = (runs: number, overs: number): InningsScore => ({ teamId: 'A', teamShortName: 'A', runs, wickets: 2, overs }) as InningsScore;
const match = (status: Match['status'], innings: InningsScore[]): Match => ({
  id: 'M',
  homeTeam: team('A'),
  awayTeam: team('B'),
  series: { id: 'S', name: 'S' },
  format: 'T20',
  status,
  venue: 'V',
  startTime: '2026-09-28T10:00:00Z',
  scorecard: { innings },
});

describe('keepNewest', () => {
  it('drops a snapshot that is behind the one shown', () => {
    const shown = match('LIVE', [inn(91, 13.1)]);
    assert.equal(keepNewest([shown], [match('LIVE', [inn(85, 13)])])[0], shown);
  });

  it('takes a snapshot that moved on', () => {
    const fresh = match('LIVE', [inn(92, 13.2)]);
    assert.equal(keepNewest([match('LIVE', [inn(91, 13.1)])], [fresh])[0], fresh);
  });

  it('never un-finishes a match or un-starts an innings', () => {
    const done = match('COMPLETED', [inn(150, 20), inn(151, 19.2)]);
    assert.equal(keepNewest([done], [match('LIVE', [inn(150, 20), inn(140, 18)])])[0], done);
    const second = match('LIVE', [inn(150, 20), inn(4, 0.3)]);
    assert.equal(keepNewest([second], [match('LIVE', [inn(150, 20)])])[0], second);
  });

  it('lets play go on in an innings closed by mistake', () => {
    const resumed = match('LIVE', [inn(150, 33.1)]);
    assert.equal(keepNewest([match('LIVE', [inn(149, 33), { ...inn(0, 0), wickets: 0 }])], [resumed])[0], resumed);
  });

  it('passes through matches it has not seen', () => {
    const n = match('UPCOMING', []);
    assert.equal(keepNewest([], [n])[0], n);
  });
});

describe('leftBehind', () => {
  it('is a card more than an over older than the match list', () => {
    const list = [inn(247, 75.4), inn(248, 65.3)];
    assert.equal(leftBehind([inn(247, 75.4), inn(247, 64.3)], list), false);
    assert.equal(leftBehind([inn(247, 75.4), inn(247, 64.2)], list), true);
    assert.equal(leftBehind([], list), true);
  });

  it('is never one the list has nothing on', () => {
    assert.equal(leftBehind([inn(10, 2)], undefined), false);
    assert.equal(leftBehind([inn(10, 2)], []), false);
  });
});

describe('cardBehind', () => {
  const card = (runs: number, overs: number, wickets = 2, taken = wickets): InningsScore[] => [
    inn(247, 75.4),
    { ...inn(runs, overs), wickets, bowling: [{ name: 'B', overs, maidens: 0, runs, wickets: taken }] } as InningsScore,
  ];

  it('spots an older copy by balls, then runs, then wickets', () => {
    assert.equal(cardBehind(card(204, 49.5), card(208, 50)), true);
    assert.equal(cardBehind(card(204, 50), card(208, 50)), true);
    assert.equal(cardBehind(card(208, 50.1, 2), card(208, 50.1, 3)), true);
    assert.equal(cardBehind(card(208, 50.1, 3, 2), card(208, 50.1, 3, 3)), true);
  });

  it('takes a newer or equal copy, and a new innings', () => {
    assert.equal(cardBehind(card(208, 50), card(204, 49.5)), false);
    assert.equal(cardBehind(card(208, 50), card(208, 50)), false);
    assert.equal(cardBehind([...card(208, 50), inn(4, 0.3)], card(208, 50)), false);
  });

  it('counts five-ball sets in The Hundred', () => {
    assert.equal(cardBehind([inn(80, 9.4)], [inn(80, 10)], 5), true);
    assert.equal(cardBehind([inn(80, 10)], [inn(80, 9.4)], 5), false);
  });
});
