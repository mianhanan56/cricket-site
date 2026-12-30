// The readings built on a scorecard, and the over cards of the ball feed. The decoder itself is the
// Worker's (worker/tests/matchCard.test.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { feedFromRows } from '../lib/api';
import { settleCard } from '../lib/innings';
import { matchSituation } from '../lib/situation';
import { liveEquation } from '../lib/telemetry';
import type { InningsScore, Match, Team } from '../types';

const team = (id: string, shortName: string): Team => ({
  id,
  name: shortName,
  shortName,
  country: shortName,
});

const testMatch = (overrides: Partial<Match> = {}): Match => ({
  id: '12WY',
  homeTeam: team('O', 'IND'),
  awayTeam: team('T', 'SL'),
  series: { id: 'S', name: 'India tour of Sri Lanka 2026' },
  format: 'TEST',
  status: 'LIVE',
  venue: 'Sinhalese Sports Club Ground',
  startTime: '2026-08-23T04:00:00.000Z',
  day: 3,
  ...overrides,
});

const inn = (
  teamId: string,
  shortName: string,
  runs: number,
  wickets: number,
  overs: number,
  extra: Partial<InningsScore> = {}
): InningsScore => ({ teamId, teamShortName: shortName, runs, wickets, overs, ...extra });

describe('the match situation', () => {
  it('states the deficit and the runs to avoid the follow on', () => {
    // The position the upstream printed as "SL trail by 300" and "needs 101 more".
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 203, 7, 58, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'SL trail by 300 runs');
    assert.equal(situation.followOn, 'SL need 101 runs more to avoid the follow on');
    assert.equal(situation.target, null);
  });

  it('drops the follow on once the margin is passed', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 304, 7, 90, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.followOn, null);
    assert.equal(situation.margin, 'SL trail by 199 runs');
  });

  it('drops the follow on in a third innings, where the choice is made', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 250, 10, 90),
      inn('T', 'SL', 40, 2, 12, { inningsNumber: 2, phase: 'CURRENT' }),
    ]);

    assert.equal(situation.followOn, null);
  });

  it('turns a fourth innings into a target', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'N-Z', 251, 10, 66.5),
      inn('T', 'WZ', 187, 10, 65.4),
      inn('O', 'N-Z', 222, 10, 51, { inningsNumber: 2 }),
      inn('T', 'WZ', 191, 3, 28.1, { inningsNumber: 2, phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'WZ trail by 95 runs');
    assert.equal(situation.target, 'WZ need 96 runs to win');
  });

  it('says lead when the side batting is ahead', () => {
    const situation = matchSituation(testMatch(), [
      inn('T', 'SL', 200, 10, 60),
      inn('O', 'IND', 260, 4, 70, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'IND lead by 60 runs');
  });

  it('says nothing on a limited-overs match, where the chase is a rate', () => {
    const situation = matchSituation(testMatch({ format: 'T20' }), [
      inn('O', 'ACA', 164, 9, 20),
      inn('T', 'BAN', 93, 4, 13.4, { phase: 'CURRENT' }),
    ]);

    assert.deepEqual(situation, { margin: null, followOn: null, target: null });
  });

  it('says nothing before a ball is bowled', () => {
    assert.deepEqual(matchSituation(testMatch({ status: 'UPCOMING' }), []), {
      margin: null,
      followOn: null,
      target: null,
    });
  });
});

describe('over summaries', () => {
  const feedPage = [
    {
      type: 'o',
      id: 1787650687864,
      overIndex: 59,
      inning: 1,
      runs: 1,
      outcomes: '1.0.0.0.0.0',
      score: '205/7',
      battingTeamName: 'Sri Lanka',
      batter1Name: 'Keshara Nuwantha',
      batter1Score: '13(52)',
      batter1Key: 'O22',
      batter2Name: 'Sonal Dinusha',
      batter2Score: '41(67)',
      batter2Key: '17H',
      bowlerName: 'Manav Suthar',
      bowlerFigures: '2-61(14.0)',
      bowlerKey: '7OY',
    },
    {
      type: 'b',
      id: 1787650674733,
      over: '59.6',
      inning: 1,
      outcome: '0',
      headline: 'Manav Suthar to Keshara Nuwantha',
      text: 'Full and tossed up down the leg.',
      score: '205/7',
    },
  ];

  it('numbers an over one above the prefix its deliveries carry', () => {
    const feed = feedFromRows(feedPage);

    // The upstream's 59.6 is the 60th over. A card numbered 59 would sit above the balls
    // of over 60 and show the wrong figures for them.
    assert.equal(feed.overs[0].over, 60);
    assert.equal(feed.balls[0].over, 59);
    assert.deepEqual(feed.overs[0].balls, ['1', '0', '0', '0', '0', '0']);
    assert.equal(feed.overs[0].runs, 1);
    assert.equal(feed.overs[0].score, '205/7');
    assert.equal(feed.overs[0].bowler?.name, 'Manav Suthar');
    assert.equal(feed.overs[0].batsmen.length, 2);
  });

  it('carries the running score and innings onto each delivery', () => {
    const feed = feedFromRows(feedPage);

    assert.equal(feed.balls[0].scoreAfter, '205/7');
    assert.equal(feed.balls[0].inning, 1);
  });
});

/** The match as the list has it: the first innings played on, no second one listed. */
const oneDay = (innings: InningsScore[] = [listed('1L2', 'MIT', 226, 5, 44.3, 'CURRENT')]): Match => ({
  id: '15P9',
  homeTeam: { id: '1L2', name: 'MIT', shortName: 'MIT', country: 'MIT' },
  awayTeam: { id: '1L3', name: 'KA', shortName: 'KA', country: 'KA' },
  series: { id: 'S', name: 'Cricket' },
  format: 'ODI',
  status: 'LIVE',
  venue: 'TBD',
  startTime: new Date(1798432200000).toISOString(),
  ballsPerOver: 6,
  ballsLimit: null,
  scorecard: { innings },
});
const listed = (teamId: string, teamShortName: string, runs: number, wickets: number, overs: number, phase: InningsScore['phase'], inningsNumber = 1) =>
  ({ teamId, teamShortName, runs, wickets, overs, phase, inningsNumber }) as InningsScore;

describe('an innings the upstream closed by mistake', () => {
  it('leaves no chase in the match list', () => {
    assert.equal(liveEquation(oneDay())?.target, null);
  });

  it('keeps forfeited innings, which are blank but played', () => {
    const innings = [
      listed('1L2', 'MIT', 300, 5, 80, 'COMPLETED'),
      listed('1L3', 'KA', 0, 0, 0, 'COMPLETED'),
      listed('1L2', 'MIT', 0, 0, 0, 'COMPLETED', 2),
      listed('1L3', 'KA', 50, 2, 12, 'CURRENT', 2),
    ];
    assert.equal(settleCard(innings, innings), innings);
  });
});

describe('the first innings of a Test', () => {
  it('is not a lead over a side yet to bat', () => {
    const innings = [{ teamId: 'O', teamShortName: 'IND', runs: 319, wickets: 8, overs: 88, inningsNumber: 1 }];
    assert.equal(matchSituation(testMatch(), innings).margin, null);
  });
});
