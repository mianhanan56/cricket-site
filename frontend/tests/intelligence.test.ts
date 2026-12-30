// The derived readings the redesign shows: telemetry, state families, the
// pulse, the momentum worm and the automation triggers. Each must come out of
// feed data and nothing else.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { InningsScore, Match, MatchNote, OverSummary, Team } from '../types';
import { liveEquation, inningsProgress, targetFromFeed } from '../lib/telemetry';
import { inningsUnderway, matchStateOf } from '../lib/matchState';
import { matchPulse, pulseTrace, recentInningsBalls, type PulseBall } from '../lib/pulse';
import { inningsWorms } from '../lib/momentum';
import { listFirings, feedFirings, describeAutomation, playerInScope, stoppedAt } from '../lib/automations';

const team = (id: string): Team => ({ id, name: id, shortName: id, country: id });
const inn = (teamId: string, runs: number, wickets: number, overs: number, extra: Partial<InningsScore> = {}): InningsScore => ({
  teamId,
  teamShortName: teamId,
  runs,
  wickets,
  overs,
  ...extra,
});

function match(over: Partial<Match> = {}): Match {
  return {
    id: 'M1',
    homeTeam: team('PAK'),
    awayTeam: team('ENG'),
    series: { id: 'S1', name: 'Cup' },
    format: 'T20',
    status: 'LIVE',
    venue: 'Lahore',
    startTime: '2026-09-25T10:00:00.000Z',
    ballsPerOver: 6,
    ...over,
  };
}

const chase = (runs: number, wickets: number, overs: number) =>
  match({
    scorecard: {
      innings: [inn('ENG', 197, 8, 20, { phase: 'COMPLETED' }), inn('PAK', runs, wickets, overs, { phase: 'CURRENT' })],
    },
  });

const ball = (i: number, runs: number, extra: Partial<PulseBall> = {}): PulseBall => ({
  id: String(1000 + i),
  over: Math.floor(i / 6),
  ball: (i % 6) + 1,
  runs,
  batRuns: runs,
  extra: null,
  isWicket: false,
  inning: 1,
  ...extra,
});

describe('liveEquation', () => {
  it('reads a chase off the CURRENT marker regardless of slot order', () => {
    const eq = liveEquation(chase(142, 4, 17.3));
    assert.ok(eq);
    assert.equal(eq.battingTeam.id, 'PAK');
    assert.equal(eq.target, 198);
    assert.equal(eq.need, 56);
    assert.equal(eq.ballsLeft, 15);
    assert.equal(eq.phase, 'DEATH');
    assert.ok(eq.rrr && Math.abs(eq.rrr - 22.4) < 0.01);
  });

  it('has no chase in a first innings, and no phase in a Test', () => {
    const first = liveEquation(match({ scorecard: { innings: [inn('PAK', 40, 1, 5.2, { phase: 'CURRENT' })] } }));
    assert.equal(first?.target, null);
    assert.equal(first?.phase, 'POWERPLAY');
    const test = liveEquation(match({ format: 'TEST', scorecard: { innings: [inn('PAK', 300, 4, 80, { phase: 'CURRENT' })] } }));
    assert.equal(test?.phase, null);
    assert.equal(inningsProgress(match({ format: 'TEST', scorecard: { innings: [inn('PAK', 300, 4, 80, { phase: 'CURRENT' })] } })), null);
  });

  it('is null for a match that is not live', () => {
    assert.equal(liveEquation(match({ status: 'COMPLETED' })), null);
  });

  it('chases a revised (DLS) target stated in the feed', () => {
    const revised = targetFromFeed([
      { kind: 'TARGET', text: 'PAK needs 170 runs in 102 balls' },
      { kind: 'TARGET', text: 'PAK needs 198 runs in 120 balls' },
    ]);
    assert.deepEqual(revised, { target: 170, balls: 102 });

    const eq = liveEquation(chase(142, 4, 15), undefined, revised);
    assert.equal(eq?.target, 170);
    assert.equal(eq?.need, 28);
    assert.equal(eq?.ballsLeft, 12);
    assert.equal(eq?.phase, null);
    assert.equal(inningsProgress(chase(142, 4, 15), undefined, revised), 90 / 102);
  });

  it('ignores a target row that cannot be a whole-innings target', () => {
    // Fewer runs than already scored: some other sentence, not the target.
    const eq = liveEquation(chase(142, 4, 15), undefined, { target: 40, balls: 30 });
    assert.equal(eq?.target, 198);
    assert.equal(targetFromFeed([{ kind: 'TARGET', text: 'Target set' }]), null);
  });
});

describe('matchStateOf', () => {
  const note = (label: string, kind: MatchNote['kind'], extra: Partial<MatchNote> = {}): MatchNote => ({
    label,
    kind,
    paused: true,
    ...extra,
  });

  it('gives every stoppage its own family', () => {
    assert.equal(matchStateOf(match({ note: note('Rain Delay', 'DELAY') })).family, 'weather');
    assert.equal(matchStateOf(match({ note: note('Stumps', 'STUMPS') })).family, 'dormant');
    assert.equal(matchStateOf(match({ note: note('Tea Break', 'BREAK') })).key, 'TEA');
    assert.equal(matchStateOf(match({ note: note('Innings Break', 'BREAK', { betweenInnings: true }) })).family, 'transition');
    assert.equal(matchStateOf(match({ note: note('Match Paused', 'SUSPENDED') })).family, 'hold');
    assert.equal(matchStateOf(match()).family, 'live');
  });

  it('reads terminal states from the note or the result', () => {
    assert.equal(matchStateOf(match({ status: 'COMPLETED', result: 'Match tied' })).key, 'TIED');
    assert.equal(matchStateOf(match({ status: 'COMPLETED', note: note('Abandoned', 'SUSPENDED', { paused: false }) })).family, 'void');
    assert.equal(matchStateOf(match({ status: 'COMPLETED', result: 'PAK won by 5 runs' })).key, 'FINISHED');
    assert.equal(matchStateOf(match({ status: 'UPCOMING', note: note('Toss delayed due to wet outfield', 'DELAY', { preToss: true }) })).key, 'RAIN');
  });

  it('reads a finished super over as a result, not the climax', () => {
    const superOver = note('Super Over', 'RESULT', { paused: false });
    assert.equal(matchStateOf(match({ note: superOver })).family, 'climax');
    assert.equal(matchStateOf(match({ status: 'COMPLETED', note: superOver, result: 'Match tied (IND won the Super Over)' })).key, 'FINISHED');
    assert.equal(matchStateOf(match({ status: 'COMPLETED', result: 'Match tied (Super Over also tied)' })).key, 'TIED');
  });
});

describe('pulse', () => {
  it('keeps the innings underway through a break but not between innings', () => {
    const note = (label: string, kind: MatchNote['kind'], extra: Partial<MatchNote> = {}): MatchNote => ({ label, kind, paused: true, ...extra });
    const at = (n: MatchNote) => inningsUnderway(matchStateOf(match({ status: 'LIVE', note: n })));
    assert.equal(at(note('Tea Break', 'BREAK')), true);
    assert.equal(at(note('Stumps', 'STUMPS')), true);
    assert.equal(at(note('Innings Break', 'BREAK', { betweenInnings: true })), false);
    assert.equal(inningsUnderway(matchStateOf(match({ status: 'COMPLETED', result: 'PAK won by 5 runs' }))), false);
  });

  it('stays silent on fewer than six legal balls', () => {
    assert.equal(matchPulse([ball(0, 4), ball(1, 0)], 'T20', 6), null);
  });

  it('builds each meter from the figure it prints', () => {
    const window = [ball(0, 0), ball(1, 4), ball(2, 6), ball(3, 0), ball(4, 1), ball(5, 0, { isWicket: true })];
    const r = matchPulse(window, 'T20', 6);
    assert.ok(r);
    const by = Object.fromEntries(r.map((x) => [x.key, x]));
    assert.equal(by.momentum.figure, '11.0 rpo');
    assert.equal(by.pressure.figure, '50% dots');
    assert.equal(by.boundaries.figure, '2 in 6');
    assert.equal(by.wickets.figure, '1 wkt');
  });

  it('waits for the window the innings has, and for wickets it can have lost', () => {
    const seven = Array.from({ length: 7 }, (_, i) => ball(i, 1));
    // A first feed frame with seven balls of an innings 60 balls old.
    assert.equal(matchPulse(seven, 'T20', 6, { ballsBowled: 60, wickets: 2 }), null);
    // Seven balls is the whole innings: that is the window.
    assert.ok(matchPulse(seven, 'T20', 6, { ballsBowled: 7, wickets: 0 }));
    const wickets = Array.from({ length: 18 }, (_, i) => ball(i, 0, { isWicket: i < 8 }));
    assert.equal(matchPulse(wickets, 'T20', 6, { ballsBowled: 90, wickets: 5 }), null);
  });

  it('counts the window in legal balls, so the label and the meters agree', () => {
    const newestFirst = Array.from({ length: 24 }, (_, i) => ball(23 - i, 1, i % 6 === 0 ? { extra: 'noball' } : {}));
    const window = recentInningsBalls(newestFirst);
    assert.equal(window.filter((b) => b.extra !== 'noball').length, 18);
    const boundaries = matchPulse(window, 'T20', 6)?.find((r) => r.key === 'boundaries');
    assert.equal(boundaries?.figure, '0 in 18');
  });

  it('keeps the window inside the innings in progress', () => {
    const newestFirst = [ball(2, 1), ball(1, 1), ball(0, 1, { inning: 0 })];
    assert.deepEqual(recentInningsBalls(newestFirst).map((b) => b.id), ['1001', '1002']);
  });

  it('drops a wicket below the line and spikes a six', () => {
    const t = pulseTrace([ball(0, 6), ball(1, 0, { isWicket: true })]);
    assert.equal(t[0].level, 1);
    assert.ok(t[1].level < 0);
  });
});

describe('inningsWorms', () => {
  it('plots only reported scores and dedupes repeated over rows', () => {
    const card = [
      inn('PAK', 60, 2, 8, {
        phase: 'CURRENT',
        fallOfWickets: [
          { wicket: 1, runs: 10, overs: 2.3, playerId: 'a', name: 'A', playerRuns: 5, playerBalls: 6 },
          { wicket: 2, runs: 41, overs: 6, playerId: 'b', name: 'B', playerRuns: 20, playerBalls: 15 },
        ],
      }),
    ];
    const over = (id: string, n: number, runs: number, score: string): OverSummary => ({
      id,
      over: n,
      inning: 0,
      runs,
      wickets: 0,
      balls: [],
      score,
      battingTeam: 'PAK',
      batsmen: [],
      bowler: null,
    });
    const [w] = inningsWorms(card, [over('1', 5, 8, '35/1'), over('2', 5, 9, '36/1'), over('3', 7, 4, '52/2')], [], 6);
    assert.deepEqual(
      w.points.map((p) => [p.balls, p.runs]),
      [[0, 0], [15, 10], [30, 36], [36, 41], [42, 52], [48, 60]]
    );
    assert.equal(w.bars.length, 2);
    assert.equal(w.bars[0].runs, 9);
  });
});

describe('automation triggers', () => {
  it('fires on start, wicket, tight chase and result — and only on change', () => {
    const upcoming = match({ status: 'UPCOMING' });
    assert.deepEqual(listFirings([upcoming], [match()]).map((f) => f.trigger), ['MATCH_START']);

    const before = chase(142, 4, 17.3);
    const after = chase(142, 5, 17.4);
    assert.deepEqual(listFirings([before], [after]).map((f) => f.trigger), ['WICKET']);
    assert.deepEqual(listFirings([after], [after]), []);

    const easy = chase(150, 2, 15);
    const tight = chase(151, 2, 16);
    assert.ok(listFirings([easy], [tight]).some((f) => f.trigger === 'CLOSE_CHASE'));

    const done = { ...after, status: 'COMPLETED' as const, result: 'ENG won by 20 runs' };
    assert.deepEqual(listFirings([after], [done]).map((f) => f.trigger), ['RESULT']);
  });

  it('fires on a team’s 50 and 100 with the Worker’s keys, the higher when both pass at once', () => {
    const team = (f: ReturnType<typeof listFirings>) => f.filter((x) => x.trigger === 'TEAM_MILESTONE').map((x) => [x.key, x.title]);
    const m = (runs: number) => match({ id: 'M1', scorecard: { innings: [inn('PAK', runs, 2, 10, { phase: 'CURRENT', inningsNumber: 1 })] } });
    assert.deepEqual(team(listFirings([m(48)], [m(51)])), [['team:M1:PAK:1:50', 'PAK reach 50']]);
    assert.deepEqual(team(listFirings([m(51)], [m(60)])), []);
    assert.deepEqual(team(listFirings([m(45)], [m(104)])), [['team:M1:PAK:1:100', 'PAK reach 100']]);
  });

  it('announces a second rain delay, but not one stoppage twice, whatever was reloaded between', () => {
    const rain = { label: 'Rain Delay', kind: 'DELAY' as const, paused: true };
    const drinks = { label: 'Drinks Break', kind: 'BREAK' as const, paused: true };
    const announced: string[] = [];
    const stops = (overs: number, note: Match['note']) => {
      const at = (n: Match['note']) =>
        match({ note: n, scorecard: { innings: [inn('PAK', 40, 1, overs, { phase: 'CURRENT' })] } });
      const keys = listFirings([at(null)], [at(note)], stoppedAt(announced)).filter((f) => f.trigger === 'STOPPAGE').map((f) => `event:${f.key}`);
      const fresh = keys.filter((k) => !announced.includes(k));
      announced.push(...fresh);
      return fresh.length;
    };
    assert.equal(stops(5.2, rain), 1);
    // The last ball lands late: the label drops out and comes back.
    assert.equal(stops(5.3, rain), 0);
    assert.equal(stops(9.1, rain), 1);
    assert.equal(stops(9.1, drinks), 1);
    const late = { label: 'Start Delayed', kind: 'DELAY' as const, paused: true };
    assert.equal(stops(0, late), 1);
    assert.equal(stops(8, late), 0, 'a day starts once');
    // A break's label left up through play is not a second break.
    assert.equal(stops(14, drinks), 0);
  });

  it('knows a player by id, and by surname only for an alert saved without one', () => {
    const scope = (id: string, name: string) => ({ kind: 'PLAYER' as const, picks: [{ id, name }] });
    assert.ok(playerInScope(scope('RS1', 'Rohit Sharma'), { player: 'R G Sharma', playerId: 'RS1' }));
    assert.ok(!playerInScope(scope('RS1', 'Rohit Sharma'), { player: 'Ishant Sharma', playerId: 'IS1' }));
    assert.ok(playerInScope(scope('Rohit Sharma', 'Rohit Sharma'), { player: 'R Sharma', playerId: 'RS1' }));
    assert.ok(playerInScope(scope('RS1', 'Rohit Sharma'), { player: 'R Sharma', playerId: null }));
    assert.ok(!playerInScope(scope('RS1', 'Rohit Sharma'), { player: 'Virat Kohli' }));
  });

  it('reads sixes and milestones off new feed rows only', () => {
    const seenBalls = new Set<string>();
    const seenEvents = new Set<string>();
    const m = match();
    const first = feedFirings(m, [ball(0, 6)], [], seenBalls, seenEvents);
    assert.equal(first[0].trigger, 'SIX');
    assert.equal(feedFirings(m, [ball(0, 6)], [], seenBalls, seenEvents).length, 0);
    const ms = feedFirings(
      m,
      [],
      [{ id: 'e1', kind: 'MILESTONE', label: 'Milestone', text: 'Babar Azam — Scored 50 in 31 Balls', over: 9 }],
      seenBalls,
      seenEvents
    );
    assert.equal(ms[0].trigger, 'FIFTY');
    assert.equal(ms[0].player, 'Babar Azam');
  });

  it('describes a rule in plain words', () => {
    assert.equal(
      describeAutomation({ triggers: ['WICKET'], scope: { kind: 'TEAM', picks: [{ id: 'PAK', name: 'Pakistan' }] } }),
      'When a wicket falls in Pakistan’s matches'
    );
    assert.equal(describeAutomation({ triggers: ['FIFTY'], scope: { kind: 'PLAYER', picks: [{ id: 'x', name: 'Babar Azam' }] } }), 'When Babar Azam reaches 50');
  });
});
