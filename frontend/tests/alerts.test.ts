import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Match, MatchStatus, Team } from '../types';
import {
  MAX_PICKS,
  coversScope,
  describeAutomation,
  matchInScope,
  parseAutomations,
  playerInScope,
  sameScope,
  scopeLabel,
  scopePhrase,
  summarizeTriggers,
  triggersForScope,
  type AutomationScope,
} from '../lib/automations';
import { activeSeries, activeTeams } from '../lib/alertSuggestions';

const team = (id: string): Team => ({ id, name: id, shortName: id, country: id });

function match(id: string, status: MatchStatus, home: string, away: string, series: string, startTime: string): Match {
  return {
    id,
    homeTeam: team(home),
    awayTeam: team(away),
    series: { id: series, name: `Series ${series}` },
    format: 'T20',
    status,
    venue: 'Somewhere',
    startTime,
    ballsPerOver: 6,
  };
}

describe('alerts with several moments', () => {
  it('reads an alert saved with a single trigger as a one-moment alert', () => {
    const [a] = parseAutomations([
      { id: 'a1', trigger: 'WICKET', scope: { kind: 'ANY' }, action: { inApp: true, system: false }, enabled: true, createdAt: 1, fired: 0, lastFiredAt: null },
    ])!;
    assert.deepEqual(a.triggers, ['WICKET']);
    assert.equal('trigger' in a, false);
  });

  it('keeps known moments once each and drops an alert with none', () => {
    const parsed = parseAutomations([
      { id: 'a1', triggers: ['SIX', 'SIX', 'NOPE', 'FOUR'], scope: { kind: 'ANY' } },
      { id: 'a2', triggers: ['NOPE'], scope: { kind: 'ANY' } },
    ])!;
    assert.deepEqual(parsed.map((a) => [a.id, a.triggers]), [['a1', ['SIX', 'FOUR']]]);
  });

  it('drops an alert whose scope is unreadable and fills missing fields', () => {
    const parsed = parseAutomations([
      { id: 'a1', triggers: ['WICKET'] },
      { id: 'a2', triggers: ['WICKET'], scope: { kind: 'MOON' } },
      { id: 'a3', triggers: ['WICKET'], scope: { kind: 'TEAM', id: 'IND', name: 'India' }, fired: 'x' },
    ])!;
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0], {
      id: 'a3',
      triggers: ['WICKET'],
      scope: { kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] },
      action: { inApp: true, system: false },
      enabled: true,
      createdAt: 0,
      fired: 0,
      lastFiredAt: null,
    });
  });

  it('reads back a saved alert unchanged', () => {
    const saved = {
      id: 'a1',
      triggers: ['SIX', 'FIFTY'],
      scope: { kind: 'SERIES', picks: [{ id: '1JK', name: 'Asia Cup' }, { id: '2KL', name: 'Big Bash League' }] },
      action: { inApp: false, system: true },
      enabled: false,
      createdAt: 1_700_000_000_000,
      fired: 4,
      lastFiredAt: 1_700_000_500_000,
    };
    assert.deepEqual(parseAutomations([saved]), [saved]);
  });

  it('describes several moments in one sentence', () => {
    assert.equal(
      describeAutomation({ triggers: ['WICKET', 'SIX', 'RESULT'], scope: { kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] } }),
      'When a wicket falls, a six is hit or a match finishes in India’s matches'
    );
    assert.equal(describeAutomation({ triggers: ['FIFTY', 'HUNDRED'], scope: { kind: 'PLAYER', picks: [{ id: 'b', name: 'Babar Azam' }] } }), 'When Babar Azam reaches 50 or 100');
  });

  it('summarises a card title, and names everything as all match events', () => {
    const scope: AutomationScope = { kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] };
    assert.equal(summarizeTriggers({ triggers: ['FIFTY', 'WICKET', 'HUNDRED'], scope }), 'Wicket + Fifty + Century');
    assert.equal(summarizeTriggers({ triggers: ['WICKET', 'SIX', 'FOUR', 'RESULT'], scope }), 'Wicket + Six + 2 more');
    assert.equal(summarizeTriggers({ triggers: triggersForScope('TEAM'), scope }), 'All match events');
    assert.equal(summarizeTriggers({ triggers: ['FIFTY', 'HUNDRED'], scope: { kind: 'PLAYER', picks: [{ id: 'x', name: 'X' }] } }), 'Fifty + Century');
  });

  it('compares scopes by kind and entity', () => {
    assert.ok(sameScope({ kind: 'ANY' }, { kind: 'ANY' }));
    assert.ok(sameScope({ kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] }, { kind: 'TEAM', picks: [{ id: 'IND', name: 'IND' }] }));
    assert.ok(!sameScope({ kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] }, { kind: 'TEAM', picks: [{ id: 'AUS', name: 'Australia' }] }));
    assert.ok(!sameScope({ kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] }, { kind: 'SERIES', picks: [{ id: 'IND', name: 'India' }] }));
  });
});

const pick = (...ids: string[]) => ids.map((id) => ({ id, name: id }));

describe('alerts with several teams, series, matches or players', () => {
  it('reads an old alert with one team, or a player saved by name only, as a list of one', () => {
    const parsed = parseAutomations([
      { id: 'a1', triggers: ['WICKET'], scope: { kind: 'TEAM', id: 'IND', name: 'India' } },
      { id: 'a2', triggers: ['FIFTY'], scope: { kind: 'PLAYER', name: 'Babar Azam' } },
      { id: 'a3', triggers: ['WICKET'], scope: { kind: 'ANY' } },
    ])!;
    assert.deepEqual(parsed.map((a) => a.scope), [
      { kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }] },
      { kind: 'PLAYER', picks: [{ id: 'Babar Azam', name: 'Babar Azam' }] },
      { kind: 'ANY' },
    ]);
  });

  it('keeps each pick once, drops unreadable ones and stops at the most allowed', () => {
    const many = Array.from({ length: MAX_PICKS + 3 }, (_, i) => ({ id: `T${i}`, name: `Team ${i}` }));
    const [a, b] = parseAutomations([
      { id: 'a1', triggers: ['WICKET'], scope: { kind: 'TEAM', picks: [{ id: 'IND', name: 'India' }, { id: 'IND', name: 'India' }, 7, { name: 'Pakistan', id: 'PAK' }] } },
      { id: 'a2', triggers: ['WICKET'], scope: { kind: 'TEAM', picks: many } },
    ])!;
    assert.deepEqual(a.scope.picks, [{ id: 'IND', name: 'India' }, { id: 'PAK', name: 'Pakistan' }]);
    assert.equal(b.scope.picks!.length, MAX_PICKS);
  });

  it('fires for a match of any picked team, series or match', () => {
    const ctx = { followedTeams: new Set<string>(), followedSeries: new Set<string>() };
    const m = match('m1', 'LIVE', 'IND', 'PAK', 'S1', '2026-09-30T10:00:00Z');
    assert.ok(matchInScope({ kind: 'TEAM', picks: pick('AUS', 'PAK') }, m, ctx));
    assert.ok(!matchInScope({ kind: 'TEAM', picks: pick('AUS', 'ENG') }, m, ctx));
    assert.ok(matchInScope({ kind: 'SERIES', picks: pick('S9', 'S1') }, m, ctx));
    assert.ok(!matchInScope({ kind: 'SERIES', picks: pick('S9') }, m, ctx));
    assert.ok(matchInScope({ kind: 'MATCH', picks: pick('m0', 'm1') }, m, ctx));
    assert.ok(!matchInScope({ kind: 'TEAM' }, m, ctx));
  });

  it('fires a player alert for any of its players', () => {
    const scope: AutomationScope = { kind: 'PLAYER', picks: [{ id: '1', name: 'Babar Azam' }, { id: '2', name: 'Virat Kohli' }] };
    assert.ok(playerInScope(scope, { player: 'V Kohli Virat' }));
    assert.ok(playerInScope(scope, { player: 'Babar Azam' }));
    assert.ok(!playerInScope(scope, { player: 'Joe Root' }));
    assert.ok(playerInScope({ kind: 'TEAM', picks: pick('IND') }, { player: 'Joe Root' }));
  });

  it('names up to three picks, then counts the rest', () => {
    assert.equal(scopePhrase({ kind: 'TEAM', picks: pick('Pakistan', 'India') }), 'in Pakistan’s or India’s matches');
    assert.equal(
      scopePhrase({ kind: 'TEAM', picks: pick('Pakistan', 'India', 'England', 'Australia', 'Ireland') }),
      'in Pakistan’s, India’s or 3 other teams’ matches'
    );
    assert.equal(scopePhrase({ kind: 'SERIES', picks: pick('BBL', 'SA20', 'ILT20') }), 'in BBL, SA20 or ILT20');
    assert.equal(scopePhrase({ kind: 'MATCH', picks: pick('A vs B', 'C vs D', 'E vs F', 'G vs H') }), 'in A vs B, C vs D or 2 other matches');
    assert.equal(
      describeAutomation({ triggers: ['FIFTY'], scope: { kind: 'PLAYER', picks: pick('Babar Azam', 'Virat Kohli') } }),
      'When Babar Azam or Virat Kohli reaches 50'
    );
    assert.equal(
      describeAutomation({ triggers: ['HUNDRED'], scope: { kind: 'PLAYER', picks: pick('A', 'B', 'C', 'D') } }),
      'When A, B or 2 other players reach 100'
    );
  });

  it('labels a card with up to three names, then a count', () => {
    assert.equal(scopeLabel({ kind: 'TEAM', picks: pick('Pakistan', 'India', 'England') }), 'Pakistan, India, England');
    assert.equal(scopeLabel({ kind: 'TEAM', picks: pick('Pakistan', 'India', 'England', 'Australia') }), 'Pakistan, India + 2 more');
  });

  it('treats an alert as covered by one that picks all the same and more', () => {
    const wide: AutomationScope = { kind: 'TEAM', picks: pick('IND', 'PAK', 'ENG') };
    assert.ok(coversScope(wide, { kind: 'TEAM', picks: pick('PAK', 'IND') }));
    assert.ok(!coversScope({ kind: 'TEAM', picks: pick('PAK', 'IND') }, wide));
    assert.ok(!coversScope(wide, { kind: 'SERIES', picks: pick('IND') }));
    assert.ok(sameScope({ kind: 'TEAM', picks: pick('IND', 'PAK') }, { kind: 'TEAM', picks: pick('PAK', 'IND') }));
  });
});

describe('team and series suggestions', () => {
  const matches = [
    match('m1', 'COMPLETED', 'NZ', 'SA', 'S1', '2026-09-20T10:00:00Z'),
    match('m2', 'UPCOMING', 'ENG', 'AUS', 'S2', '2026-10-05T10:00:00Z'),
    match('m3', 'UPCOMING', 'NZ', 'SA', 'S1', '2026-10-01T10:00:00Z'),
    match('m4', 'LIVE', 'IND', 'PAK', 'S3', '2026-09-30T10:00:00Z'),
    match('m5', 'COMPLETED', 'WI', 'SL', 'S4', '2026-09-25T10:00:00Z'),
    match('m6', 'UPCOMING', 'TBA', 'TBC', 'S5', '2026-10-02T10:00:00Z'),
  ];

  it('orders teams by playing now, then next to play, and skips placeholders', () => {
    assert.deepEqual(activeTeams(matches, 10).map((t) => t.id), ['IND', 'PAK', 'NZ', 'SA', 'ENG', 'AUS']);
    assert.deepEqual(activeTeams(matches, 3).map((t) => t.id), ['IND', 'PAK', 'NZ']);
  });

  it('orders series by on now, running, upcoming, then recently finished', () => {
    assert.deepEqual(activeSeries(matches, 10).map((s) => s.id), ['S3', 'S1', 'S5', 'S2', 'S4']);
  });
});
