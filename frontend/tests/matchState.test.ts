// The match-state rules, pinned.
//
// This suite exists because one bug kept coming back in different clothes: a
// match that had stopped playing being shown as LIVE, or a match being played
// being shown as stopped. Every case below is a real payload seen in the upstream
// feed, kept as a fixture, so a future change to the rules has to say out loud
// which of these it is willing to break.
//
// The rule the suite enforces, and the reason the cases read the way they do:
// The upstream's own report of the match state wins unless something *observed*
// contradicts it — a delivery bowled seconds ago, a score that moved, or a card
// that cannot be true alongside the label. Never a convention about how cricket
// is usually run. Conventions are what produced the recurring bug: "a day's play
// closes at the end of an over" is true of a day that runs its course and false
// of one called off for bad light.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isStaleStoppage } from '../lib/api';
import { isAtStumps, isLiveNow } from '../lib/matchState';
import { isUnofficialTest, isInternationalMatch, topSides } from '../lib/matchType';
import type { InningsScore, Match, MatchNote, Team } from '../types';

// --- fixtures ---------------------------------------------------------------

const team = (id: string, shortName: string): Team => ({
  id,
  name: shortName,
  shortName,
  country: shortName,
});

const innings = (
  shortName: string,
  runs: number,
  wickets: number,
  overs: number,
  extra: Partial<InningsScore> = {}
): InningsScore => ({
  teamId: shortName,
  teamShortName: shortName,
  runs,
  wickets,
  overs,
  ...extra,
});

const stumps: MatchNote = { label: 'Stumps', kind: 'STUMPS', paused: true };
const lunch: MatchNote = { label: 'Lunch Break', kind: 'BREAK', paused: true };
const inningsBreak: MatchNote = {
  label: 'Innings Break',
  kind: 'BREAK',
  paused: true,
  betweenInnings: true,
};
const rain: MatchNote = { label: 'Rain Delay', kind: 'DELAY', paused: true };
const tossDelayed: MatchNote = {
  label: 'Toss Delayed',
  kind: 'DELAY',
  paused: true,
  preToss: true,
};

const TEST_CHECK = { format: 'TEST' as const, perOver: 6 };
const T20_CHECK = { format: 'T20' as const, perOver: 6 };

// --- the recurring bug ------------------------------------------------------

describe('stumps', () => {
  // IND v SL, Colombo, day 3: SL 265/8 in 83.4 overs, the day ended early with
  // rain about. The upstream sent a:"$l", res:"Stumps"; the old over-boundary rule read
  // the part-bowled over as proof of play and the card said LIVE.
  it('is kept when the day ended mid-over', () => {
    const check = {
      ...TEST_CHECK,
      innings: [innings('IND', 503, 9, 138), innings('SL', 265, 8, 83.4, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(stumps, check), false);
  });

  it('is kept when the day ended on a completed over', () => {
    const check = {
      ...TEST_CHECK,
      innings: [innings('IND', 503, 9, 138), innings('SL', 265, 8, 84, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(stumps, check), false);
  });

  // The signal that does contradict it: someone is bowling.
  it('is dropped when a delivery landed seconds ago', () => {
    const now = Date.parse('2026-08-25T10:00:00.000Z');
    const check = {
      ...TEST_CHECK,
      innings: [innings('IND', 503, 9, 138), innings('SL', 265, 8, 83.4, { phase: 'CURRENT' })],
      lastBallAt: new Date(now - 20_000).toISOString(),
      now,
    };

    assert.equal(isStaleStoppage(stumps, check), true);
  });

  it('survives a delivery from before the interval', () => {
    const now = Date.parse('2026-08-25T10:00:00.000Z');
    const check = {
      ...TEST_CHECK,
      innings: [innings('IND', 503, 9, 138), innings('SL', 265, 8, 83.4, { phase: 'CURRENT' })],
      // Ten minutes: the players are off, whatever the last ball was.
      lastBallAt: new Date(now - 600_000).toISOString(),
      now,
    };

    assert.equal(isStaleStoppage(stumps, check), false);
  });
});

describe('intervals inside an innings', () => {
  // Lunch taken early for rain, called mid-over. The same false convention that
  // broke stumps would call this a latch too.
  it('are kept when called mid-over', () => {
    const check = { ...TEST_CHECK, innings: [innings('SL', 120, 3, 41.2, { phase: 'CURRENT' })] };

    assert.equal(isStaleStoppage(lunch, check), false);
  });

  it('are dropped when a delivery landed seconds ago', () => {
    const now = Date.parse('2026-08-25T10:00:00.000Z');
    const check = {
      ...TEST_CHECK,
      innings: [innings('SL', 120, 3, 41.2, { phase: 'CURRENT' })],
      lastBallAt: new Date(now - 30_000).toISOString(),
      now,
    };

    assert.equal(isStaleStoppage(lunch, check), true);
  });
});

describe('an innings break', () => {
  // ACA v BAN-HP: the upstream still reported "Innings Break" with the chase 13.4 overs
  // deep. That is not a convention argument — no innings has just ended — so the
  // note goes, with no ball feed needed.
  it('is dropped when the innings under it is in progress', () => {
    const check = {
      ...T20_CHECK,
      innings: [innings('ACA', 164, 9, 20), innings('BAN', 93, 4, 13.4, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(inningsBreak, check), true);
  });

  it('is kept between the two innings', () => {
    const check = { ...T20_CHECK, innings: [innings('ACA', 164, 9, 20, { phase: 'CURRENT' })] };

    assert.equal(isStaleStoppage(inningsBreak, check), false);
  });

  // All out on the third ball is a real innings break at 17.3 overs.
  it('is kept when the innings ended mid-over', () => {
    const check = { ...T20_CHECK, innings: [innings('GOR', 112, 10, 17.3, { phase: 'CURRENT' })] };

    assert.equal(isStaleStoppage(inningsBreak, check), false);
  });

  it('is kept before a ball is bowled', () => {
    const check = {
      ...T20_CHECK,
      innings: [innings('ACA', 164, 9, 20), innings('BAN', 0, 0, 0, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(inningsBreak, check), false);
  });

  // An 11-over-a-side game: the chase is complete at 11 overs, not at the
  // format's 20, so there is nothing left for the note to contradict. Read off
  // the first innings, the same way the required rate is.
  it('is kept over a completed chase in a shortened match', () => {
    const check = {
      ...T20_CHECK,
      innings: [innings('THA-W', 91, 4, 11), innings('PAK-W', 95, 3, 11, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(inningsBreak, check), false);
  });
});

describe('weather', () => {
  // Rain and bad light stop play wherever the over stands and are never judged:
  // nothing in a scorecard says whether it has stopped raining.
  it('is never called a latch', () => {
    const now = Date.parse('2026-08-25T10:00:00.000Z');
    const check = {
      ...TEST_CHECK,
      innings: [innings('SL', 120, 3, 41.2, { phase: 'CURRENT' })],
      lastBallAt: new Date(now - 20_000).toISOString(),
      now,
    };

    assert.equal(isStaleStoppage(rain, check), false);
  });
});

describe('a toss the upstream still calls delayed', () => {
  // THA-W v PAK-W, Women's Asian Games T20 2026: the upstream sent "Toss Delayed" with
  // the chase 4.3 overs deep, and it stood all match. The match page lost the
  // last ball, the striker mark and the whole bowling panel with it, because all
  // three hang off there being no stoppage.
  it('is dropped once a ball has been bowled', () => {
    const check = {
      ...T20_CHECK,
      innings: [innings('THA-W', 91, 4, 11), innings('PAK-W', 37, 2, 4.3, { phase: 'CURRENT' })],
    };

    assert.equal(isStaleStoppage(tossDelayed, check), true);
  });

  // The toss is a one-time gate, so unlike an interval this needs no ball feed
  // and no timing window — the first innings alone settles it.
  it('is dropped in a first innings, with no ball feed to ask', () => {
    const check = { ...T20_CHECK, innings: [innings('THA-W', 12, 0, 2.1, { phase: 'CURRENT' })] };

    assert.equal(isStaleStoppage(tossDelayed, check), true);
  });

  it('is kept while no cricket has been played', () => {
    assert.equal(isStaleStoppage(tossDelayed, { ...T20_CHECK, innings: [] }), false);
  });

  it('is kept over an innings opened but not started', () => {
    const check = { ...T20_CHECK, innings: [innings('THA-W', 0, 0, 0, { phase: 'CURRENT' })] };

    assert.equal(isStaleStoppage(tossDelayed, check), false);
  });
});

describe('a delayed start of day', () => {
  // SA v ENG, Centurion, day 4: "Start Delayed" (wet outfield) stayed up after
  // play began and SA were bowled out at 428 in 108.2 overs.
  const startDelayed: MatchNote = { label: 'Start Delayed', kind: 'DELAY', detail: '(wet outfield)', paused: true, fromText: true };
  const now = Date.parse('2026-12-29T09:00:00.000Z');
  const card = [innings('SA', 247, 10, 75.4), innings('ENG', 267, 10, 60.2), innings('SA', 428, 9, 108.1, { phase: 'CURRENT' })];

  it('is kept while the last ball is from the day before', () => {
    const check = { ...TEST_CHECK, innings: card, lastBallAt: new Date(now - 16 * 3_600_000).toISOString(), now };

    assert.equal(isStaleStoppage(startDelayed, check), false);
  });

  it('is dropped once a ball has been bowled today', () => {
    const check = { ...TEST_CHECK, innings: card, lastBallAt: new Date(now - 30 * 60_000).toISOString(), now };

    assert.equal(isStaleStoppage(startDelayed, check), true);
  });

  it('is kept with no ball feed to judge by', () => {
    assert.equal(isStaleStoppage(startDelayed, { ...TEST_CHECK, innings: card }), false);
  });

  it('does not cover other delays that mention a start', () => {
    const check = { ...TEST_CHECK, innings: card, lastBallAt: new Date(now - 30 * 60_000).toISOString(), now };
    const later: MatchNote = { ...startDelayed, label: 'Start of second session delayed due to rain' };

    assert.equal(isStaleStoppage(later, check), false);
    assert.equal(isStaleStoppage({ ...startDelayed, label: 'Day 4 start delayed' }, check), true);
  });

  it('does not cover a rain delay later in the day', () => {
    const check = { ...TEST_CHECK, innings: card, lastBallAt: new Date(now - 30 * 60_000).toISOString(), now };

    assert.equal(isStaleStoppage(rain, check), false);
  });
});

describe('what counts as live', () => {
  const test = (status: Match['status'], note: MatchNote | null): Match => ({
    id: 'T1',
    homeTeam: team('A', 'ROI'),
    awayTeam: team('B', 'J&K'),
    series: { id: 'S', name: 'Irani Cup' },
    format: 'TEST',
    status,
    venue: 'Ground',
    startTime: '2026-10-01T04:00:00.000Z',
    note,
  });

  it('takes a Test at stumps out of Live, and only that', () => {
    assert.equal(isLiveNow(test('LIVE', stumps)), false);
    assert.equal(isAtStumps(test('LIVE', stumps)), true);
    for (const note of [null, lunch, inningsBreak, rain]) assert.equal(isLiveNow(test('LIVE', note)), true);
  });

  it('never counts a finished or unstarted match', () => {
    assert.equal(isLiveNow(test('COMPLETED', null)), false);
    assert.equal(isAtStumps(test('COMPLETED', stumps)), false);
    assert.equal(isLiveNow(test('UPCOMING', null)), false);
  });
});

describe('competition and format labels', () => {
  const side = (name: string, shortName: string): Team => ({ ...team(shortName, shortName), name });
  const m = (home: Team, away: Team, format: Match['format'] = 'TEST') =>
    ({ homeTeam: home, awayTeam: away, format }) as Match;

  it('files youth and women national sides as international', () => {
    assert.equal(isInternationalMatch(m(side('Pakistan U19 Women', 'PAK-WU19'), side('Sri Lanka Under-19 Women', 'SL-WU19'))), true);
    assert.equal(isInternationalMatch(m(side('Pakistan Blues', 'PKB'), side('Pakistan', 'PAK'))), false);
  });

  it('calls a multi-day match a Test only between senior full-member sides', () => {
    assert.equal(isUnofficialTest(m(side('India', 'IND'), side('Australia', 'AUS'))), false);
    assert.equal(isUnofficialTest(m(side('India Women', 'IND-W'), side('England Women', 'ENG-W'))), false);
    assert.equal(isUnofficialTest(m(side('Australia A', 'AUS-A'), side('India A', 'IND-A'))), true);
    assert.equal(isUnofficialTest(m(side('Rest of India', 'ROI'), side('Vidarbha', 'VID'))), true);
    assert.equal(isUnofficialTest(m(side('Rest of India', 'ROI'), side('Vidarbha', 'VID'), 'ODI')), false);
  });
});

describe('topSides', () => {
  const side = (name: string, shortName: string) => ({ name, shortName });
  it('counts senior top-ten XIs, men or women', () => {
    assert.equal(topSides({ homeTeam: side('Pakistan', 'PAK'), awayTeam: side('Sri Lanka', 'SL') }), 2);
    assert.equal(topSides({ homeTeam: side('India Women', 'IND-W'), awayTeam: side('Ireland Women', 'IRE-W') }), 1);
    assert.equal(topSides({ homeTeam: side('Papua New Guinea', 'PNG'), awayTeam: side('Qatar', 'QAT') }), 0);
  });
  it('leaves out A sides and domestic namesakes', () => {
    assert.equal(topSides({ homeTeam: side('Australia A', 'AUS-A'), awayTeam: side('India A', 'IND-A') }), 0);
    assert.equal(topSides({ homeTeam: side('South Australia', 'SA'), awayTeam: side('Queensland', 'QLD') }), 0);
  });
});
