// The match list as the site shows it, from rows the upstream really served.
//
// One bug kept coming back in different clothes: a match that had stopped playing shown as LIVE, or
// one being played shown as stopped. The upstream's own report wins unless something observed
// contradicts it (a score that moved, a card that can't be true alongside the label), never a
// convention about how cricket is usually run. frontend/tests/matchState.test.ts has the other half.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeList, resultText, rowsOf, toMatch as decode, toMatchFormat, toMatchStatus, type RawMatch } from '../src/matches/decode';
import { nameRows, resolveNames } from '../src/matches/names';
import { BreakWatch, clearResumedStoppages, decodeMatchNote, pickNote, type KeptWatch, type StoppageWatch } from '../src/matches/notes';
import type { InningsScore, Match, MatchNote, Names, Team } from '../src/shared';

const NOW = Date.UTC(2026, 11, 29, 9, 34, 56);
const toMatch = (id: string, m: RawMatch, names: Names) => decode(id, m, names, NOW);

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
const feedNames = (teams: Record<string, string>) =>
  ({
    t: new Map(Object.entries(teams).map(([k, sn]) => [k, { key: k, name: sn, shortName: sn }])),
    v: new Map(),
    s: new Map(),
    p: new Map(),
  }) as Names;

const sides = (m: Match) =>
  [m.homeTeam, m.awayTeam].map((t) =>
    (m.scorecard?.innings ?? [])
      .filter((i) => i.teamId === t.id)
      .map((i) => `${i.runs}/${i.wickets}${i.phase === 'CURRENT' ? '*' : ''}`)
      .join(' & ')
  );

// --- the list's own clock ---------------------------------------------------

describe('a stoppage the score plays through', () => {
  const match = (overs: number, note: MatchNote | null): Match => ({
    id: 'M1',
    homeTeam: team('A', 'AAA'),
    awayTeam: team('B', 'BBB'),
    series: { id: 'S', name: 'Series' },
    format: 'T20',
    status: 'LIVE',
    venue: 'Ground',
    startTime: '2026-08-25T09:00:00.000Z',
    note,
    scorecard: { innings: [innings('AAA', 90, 3, overs, { phase: 'CURRENT' })] },
  });

  it('is dropped once the same note stands over a moving score', () => {
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    // First sight of the break: nothing contradicts it yet, so it stands.
    let out = clearResumedStoppages([match(12, lunch)], watch, now);
    assert.equal(out[0].note?.kind, 'BREAK');

    // Next poll, same label, score has moved — somebody is bowling.
    now += 2_000;
    out = clearResumedStoppages([match(12.4, lunch)], watch, now);
    assert.equal(out[0].note, null);
  });

  it('is kept while the score sits still', () => {
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    let out = clearResumedStoppages([match(12, stumps)], watch, now);
    assert.equal(out[0].note?.kind, 'STUMPS');

    for (let i = 0; i < 5; i++) {
      now += 2_000;
      out = clearResumedStoppages([match(12, stumps)], watch, now);
      assert.equal(out[0].note?.kind, 'STUMPS', 'stumps must survive a static score');
    }
  });

  it('comes back when the score settles again', () => {
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    clearResumedStoppages([match(12, lunch)], watch, now);
    now += 2_000;
    assert.equal(clearResumedStoppages([match(12.4, lunch)], watch, now)[0].note, null);

    // Well past the resumption window with no further movement: the players are
    // off, whatever moved earlier.
    now += 200_000;
    assert.equal(
      clearResumedStoppages([match(12.4, lunch)], watch, now)[0].note?.kind,
      'BREAK'
    );
  });

  it('stays down once a whole passage of play has run under it', () => {
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    clearResumedStoppages([match(12, lunch)], watch, now);
    for (const overs of [12.1, 12.2, 12.3]) {
      now += 40_000;
      clearResumedStoppages([match(overs, lunch)], watch, now);
    }

    // The end of an over holds the score still for minutes; the label is still a latch.
    now += 400_000;
    assert.equal(clearResumedStoppages([match(12.3, lunch)], watch, now)[0].note, null);
  });

  it('is believed again once the score has stood still for an hour, as at stumps that night', () => {
    const watch = new BreakWatch();
    const at = (overs: number, minute: number) => watch.judge([match(overs, stumps)], NOW + minute * 60_000)[0].note;
    for (let i = 0; i < 6; i++) at(10 + i, i);
    const shown = Array.from({ length: 60 }, (_, i) => Boolean(at(15, 6 + i)));
    assert.equal(shown.indexOf(true), 59);
    assert.equal(at(16, 66), null);
  });

  it('waits out that hour once, though the watch restarts part way', () => {
    let watch = new BreakWatch();
    let kept: KeptWatch | null = null;
    const look = (overs: number, minute: number) => {
      const [{ note }] = watch.judge([match(overs, stumps)], NOW + minute * 60_000);
      kept = watch.toKeep() ?? kept;
      return Boolean(note);
    };
    for (let i = 0; i <= 8; i++) look(10 + i, i);
    for (let i = 9; i < 63; i++) look(18, i);
    watch = new BreakWatch();
    watch.restore(structuredClone(kept!));
    const shown = Array.from({ length: 10 }, (_, i) => look(18, 63 + i));
    assert.equal(shown.indexOf(true), 5);
  });

  it('drops "Start Delayed" for good once the score moves under it', () => {
    const startDelayed: MatchNote = { label: 'Start Delayed', kind: 'DELAY', paused: true, fromText: true };
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    // Shown at once: until a ball is bowled, nothing says the day has started.
    assert.equal(clearResumedStoppages([match(12, startDelayed)], watch, now)[0].note?.kind, 'DELAY');
    now += 200_000;
    assert.equal(clearResumedStoppages([match(12, startDelayed)], watch, now)[0].note?.kind, 'DELAY');
    now += 2_000;
    assert.equal(clearResumedStoppages([match(12.1, startDelayed)], watch, now)[0].note, null);

    // An innings ends and the score sits still for the break; the day has still started.
    now += 900_000;
    assert.equal(clearResumedStoppages([match(12.1, startDelayed)], watch, now)[0].note, null);
  });

  it('gives way to the innings break the scores show', () => {
    const textLunch: MatchNote = { ...lunch, fromText: true };
    const allOut: Match = {
      ...match(20, textLunch),
      scorecard: { innings: [innings('AAA', 140, 10, 19.2), innings('BBB', 0, 0, 0, { phase: 'CURRENT' })] },
    };

    assert.equal(clearResumedStoppages([allOut], new Map(), 1_000_000)[0].note?.label, 'Innings Break');
  });

  it('keeps "Start Delayed" over an overnight declaration', () => {
    const startDelayed: MatchNote = { label: 'Start Delayed', kind: 'DELAY', paused: true, fromText: true };
    const watch = new Map<string, StoppageWatch>();
    const declared: Match = {
      ...match(12, startDelayed),
      scorecard: { innings: [innings('AAA', 90, 3, 12, { declared: true }), innings('BBB', 0, 0, 0, { phase: 'CURRENT' })] },
    };

    clearResumedStoppages([match(12, startDelayed)], watch, 1_000_000);
    assert.equal(clearResumedStoppages([declared], watch, 1_002_000)[0].note?.label, 'Start Delayed');
  });

  it('holds back a text-only break until the score has stood still', () => {
    const textLunch: MatchNote = { ...lunch, fromText: true };
    const watch = new Map<string, StoppageWatch>();
    let now = 1_000_000;

    assert.equal(clearResumedStoppages([match(12, textLunch)], watch, now)[0].note, null);
    now += 60_000;
    assert.equal(clearResumedStoppages([match(12, textLunch)], watch, now)[0].note, null);
    now += 100_000;
    assert.equal(clearResumedStoppages([match(12, textLunch)], watch, now)[0].note?.kind, 'BREAK');
  });
});

// --- what the upstream sent, decoded ------------------------------------------------

describe('the raw feed', () => {
  // The exact fields the two Tests at stumps carried.
  const atStumps: RawMatch = {
    statusCode: '$l',
    team1Key: 'W',
    team2Key: 'Q',
    seriesKey: '^2BG',
    venueKey: 'GY',
    startTime: 1787459400000,
    statusText: 'Stumps',
    packedState: 30,
    firstInningsScore: '!503/9(138.0',
    secondInningsScore: '265/8(83.4',
    format: 'Test',
  };

  it('decodes "$l" as stumps, paused, and not between innings', () => {
    const note = decodeMatchNote(atStumps, { first: 'IND', second: 'SL' });

    assert.equal(note?.kind, 'STUMPS');
    assert.equal(note?.paused, true);
    assert.notEqual(note?.betweenInnings, true);
  });

  it('keeps a Test at stumps live rather than finished', () => {
    // Both facts at once, and the reason they are separate fields: the match is
    // in progress, and nobody is batting.
    assert.equal(toMatchStatus(atStumps), 'LIVE');
  });

  it('decodes "$a" as an innings break, flagged as between innings', () => {
    const note = decodeMatchNote({ ...atStumps, statusCode: '$a' }, { first: 'IND', second: 'SL' });

    assert.equal(note?.kind, 'BREAK');
    assert.equal(note?.betweenInnings, true);
  });

  it('flags "$s" as a toss that has not been made', () => {
    const note = decodeMatchNote({ ...atStumps, statusCode: '$s' }, { first: 'IND', second: 'SL' });

    assert.equal(note?.kind, 'DELAY');
    assert.equal(note?.preToss, true);
  });

  it('drops a qualifier the status label already states', () => {
    const repeated = decodeMatchNote({ ...atStumps, statusCode: '$w', statusDetail: '(wet outfield)' });
    const extra = decodeMatchNote({ ...atStumps, statusCode: '$f', statusDetail: '(wet outfield)' });

    assert.equal(repeated?.detail, null);
    assert.equal(extra?.detail, '(wet outfield)');
  });

  // The upstream sends this one as prose as often as as a code — the wording in the feed
  // that started all this was "Toss Delayed", with no "$s" beside it.
  it('flags the same status sent as text', () => {
    const note = decodeMatchNote(
      { ...atStumps, statusCode: '', statusText: 'Toss Delayed' },
      { first: 'IND', second: 'SL' }
    );

    assert.equal(note?.label, 'Toss Delayed');
    assert.equal(note?.preToss, true);
  });

  // The toss having happened is the opposite claim, and contradicts nothing.
  it('does not flag the toss result', () => {
    const note = decodeMatchNote({ ...atStumps, statusCode: '^1' }, { first: 'IND', second: 'SL' });

    assert.equal(note?.kind, 'TOSS');
    assert.notEqual(note?.preToss, true);
  });

  it('reads status words, not letters inside team names', () => {
    const kind = (statusText: string) => decodeMatchNote({ ...atStumps, statusCode: '', statusText })?.kind;

    assert.equal(kind('Bahrain opt to bat'), 'INFO');
    assert.equal(kind('Ukraine need 40 runs'), 'INFO');
    assert.equal(kind('Team India arrive at the ground'), 'INFO');
    assert.equal(kind('Tea Break'), 'BREAK');
    assert.equal(kind('Rain stops play'), 'DELAY');
    assert.equal(kind('Start Delayed'), 'DELAY');
  });
});

describe('format', () => {
  it('reads a bare T10 off the format slot in the packed state, and The Hundred off its balls per over', () => {
    assert.equal(toMatchFormat({ packedState: 7 } as RawMatch), 'T10');
    assert.equal(toMatchFormat({ packedState: 7, ballsPerOver: 5 } as RawMatch), 'HUNDRED');
    assert.equal(toMatchFormat({ format: 'T10', packedState: 4 } as RawMatch), 'T10');
    assert.equal(toMatchFormat({ format: 'T20', packedState: 4 } as RawMatch), 'T20');
    assert.equal(toMatchFormat({ format: 'The Hundred' } as RawMatch), 'HUNDRED');
  });
});

describe('follow-ons in the match list', () => {
  const row = { statusCode: '', startTime: 1792310400000, venueKey: 'V', seriesKey: 'S', format: 'Test' };

  it('puts a live follow-on innings on the side that followed on', () => {
    const m = toMatch(
      '10MR',
      {
        ...row,
        packedState: 42,
        statusCode: '$d',
        team1Key: 'P',
        team2Key: 'Q',
        currentInnings: 4,
        firstInningsScore: '!425/9(127.1',
        secondInningsScore: '99/10(42.3',
        thirdInningsScore: '50/1(17.0',
        statusText: 'Tea Break',
      },
      feedNames({ P: 'SA', Q: 'AUS' })
    );
    assert.deepEqual(sides(m), ['425/9', '99/10 & 50/1*']);
  });

  it('leaves a normal fourth innings where it is', () => {
    const m = toMatch(
      '133Z',
      {
        ...row,
        packedState: 30,
        statusCode: '$l',
        team1Key: '3L',
        team2Key: '3K',
        currentInnings: 6,
        firstInningsScore: '!440/6(110.0',
        secondInningsScore: '339/10(105.1',
        thirdInningsScore: '!262/5(51.3',
        fourthInningsScore: '30/3(15.0',
        statusText: 'Stumps',
      },
      feedNames({ '3L': 'A', '3K': 'B' })
    );
    assert.deepEqual(sides(m), ['440/6 & 262/5', '339/10 & 30/3*']);
  });

  it('reads an innings win and drops the 0/0 nobody batted', () => {
    const m = toMatch(
      '146W',
      {
        ...row,
        packedState: 46,
        team1Key: 'GJ',
        team2Key: 'H3',
        currentInnings: 4,
        firstInningsScore: '404/10(129.3',
        secondInningsScore: '225/10(84.1',
        thirdInningsScore: '143/10(58.3',
        fourthInningsScore: '0/0(0.0',
        statusText: 'KER won by an innings and 36 runs',
      },
      feedNames({ GJ: 'KER', H3: 'ODSA' })
    );
    assert.deepEqual(sides(m), ['404/10', '225/10 & 143/10']);
  });

  it('reads a chase after a follow-on from the result', () => {
    const m = toMatch(
      '1471',
      {
        ...row,
        packedState: 46,
        team1Key: 'HC',
        team2Key: 'H0',
        currentInnings: 5,
        firstInningsScore: '456/10(152.5',
        secondInningsScore: '206/10(64.5',
        thirdInningsScore: '335/10(116.2',
        fourthInningsScore: '86/3(16.5',
        statusText: 'PUN won by 7 wickets',
      },
      feedNames({ HC: 'PUN', H0: 'CHG' })
    );
    assert.deepEqual(sides(m), ['456/10 & 86/3', '206/10 & 335/10']);
  });

  it('reads that chase while it is on', () => {
    const m = toMatch(
      '1471',
      {
        ...row,
        packedState: 42,
        team1Key: 'HC',
        team2Key: 'H0',
        currentInnings: 5,
        firstInningsScore: '456/10(152.5',
        secondInningsScore: '206/10(64.5',
        thirdInningsScore: '335/10(116.2',
        fourthInningsScore: '50/2(9.0',
      },
      feedNames({ HC: 'PUN', H0: 'CHG' })
    );
    assert.deepEqual(sides(m), ['456/10 & 50/2*', '206/10 & 335/10']);
  });

  it('keeps the sides alternating on a win by runs', () => {
    const m = toMatch(
      '14R1',
      {
        ...row,
        packedState: 46,
        team1Key: '1CJ',
        team2Key: '1CN',
        currentInnings: 6,
        firstInningsScore: '201/10(71.0',
        secondInningsScore: '250/10(63.0',
        thirdInningsScore: '323/10(79.2',
        fourthInningsScore: '264/10(72.5',
        statusText: 'KHU won by 10 runs',
      },
      feedNames({ '1CJ': 'KHU', '1CN': 'CHT' })
    );
    assert.deepEqual(sides(m), ['201/10 & 323/10', '250/10 & 264/10']);
  });
});

describe('an innings the upstream closed by mistake', () => {
  // 15P9 on 2026-12-28: closed at 149/5, then played on, with the second innings listed at 0/0.
  const row = {
    team1Key: '1L2',
    team2Key: '1L3',
    seriesKey: 'S',
    venueKey: 'V',
    format: 'List A',
    packedState: 5,
    currentInnings: 1,
    firstInningsScore: '226/5(44.3',
    secondInningsScore: '0/0(0.0',
    startTime: 1798432200000,
  };
  const names = feedNames({ '1L2': 'MIT', '1L3': 'KA' });

  it('leaves no chase in the list', () => {
    assert.deepEqual(sides(toMatch('15P9', row, names)), ['226/5*', '']);
  });

  it('keeps forfeited innings, which are blank but played', () => {
    const m = toMatch(
      '15P9',
      {
        ...row,
        format: 'Test',
        packedState: 42,
        currentInnings: 6,
        firstInningsScore: '!300/5(80.0',
        secondInningsScore: '!0/0(0.0',
        thirdInningsScore: '!0/0(0.0',
        fourthInningsScore: '50/2(12.0',
      },
      names
    );
    assert.equal(m.scorecard?.innings.length, 4);
  });
});

describe('text statuses that are not stoppages', () => {
  const raw = {
    team1Key: 'P',
    team2Key: 'Q',
    seriesKey: 'S',
    venueKey: 'V',
    startTime: 1785542400000,
  };

  it('does not mark a toss or a session label as paused', () => {
    for (const statusText of ['Pakistan won the toss and chose to bat', 'Day 2 - Session 1']) {
      const note = decodeMatchNote({ ...raw, statusText });
      assert.equal(note?.paused, false, statusText);
    }
    assert.equal(decodeMatchNote({ ...raw, statusText: 'Rain delay' })?.paused, true);
  });

  it('lets a derived innings break beat a toss text', () => {
    const toss = decodeMatchNote({ ...raw, statusText: 'Pakistan won the toss and chose to bat' });
    const derived = { label: 'Innings Break', kind: 'BREAK' as const, detail: null, paused: true, betweenInnings: true };
    assert.equal(pickNote(toss, derived, { innings: [], format: 'T20' })?.label, 'Innings Break');
  });
});

describe('a finished match without result text', () => {
  const raw = {
    team1Key: 'P',
    team2Key: 'Q',
    seriesKey: 'S',
    venueKey: 'V',
    format: 'T20',
    startTime: 1785542400000,
    finishTime: 1785556800000,
  };

  it('shows the coded ending, never the code', () => {
    assert.equal(toMatch('M1', { ...raw, statusCode: '$x' }, feedNames({ P: 'PAK', Q: 'IND' })).result, 'No Result');
    assert.equal(toMatch('M1', { ...raw, statusCode: '&aZ9' }, feedNames({ P: 'PAK', Q: 'IND' })).result, null);
  });
});

describe('a finished match result line', () => {
  it('waits out a stoppage the upstream left in place of the result', () => {
    assert.equal(resultText('Tea Break'), null);
    assert.equal(resultText('Stumps'), null);
    assert.equal(resultText(''), null);
  });

  it('keeps real results, rain-affected ones too', () => {
    assert.equal(resultText('SA won by an innings and 31 runs'), 'SA won by an innings and 31 runs');
    assert.equal(resultText('Match abandoned due to rain'), 'Match abandoned due to rain');
    assert.equal(resultText('Match drawn'), 'Match drawn');
  });
});

describe('the list as a whole', () => {
  const row = { team1Key: 'P', team2Key: 'Q', seriesKey: '^S', venueKey: 'V', packedState: 0, startTime: 1785542400000 };
  const names = feedNames({ P: 'PAK', Q: 'IND' });

  it('drops stubs, and takes a body with no matches for a fault', () => {
    assert.deepEqual(rowsOf({ A: row, B: {}, C: null, D: { ...row, team2Key: '^' } }).map(([id]) => id), ['A']);
    for (const body of [[], {}, { error: 'busy' }, '<html>', undefined, null]) assert.throws(() => rowsOf(body), String(body));
  });

  it('leaves out a row it cannot read and keeps the others', (t) => {
    t.mock.method(console, 'warn', () => {});
    const odd = { ...row, statusText: 7 } as unknown as RawMatch;
    assert.deepEqual(decodeList([['A', odd], ['B', row]], names, NOW).map((m) => m.id), ['B']);
    assert.throws(() => decodeList([['A', odd], ['C', odd], ['B', row]], names, NOW), 'most unreadable is a failure');
  });

  it('is not thrown by odd keys, codes or endless text', () => {
    const odd = { ...row, team1Key: 7, playerOfMatch: {} } as unknown as RawMatch;
    assert.deepEqual(rowsOf({ A: odd, B: { ...row, playerOfMatch: {} } }).map(([id]) => id), ['B']);
    assert.equal(toMatch('A', { ...row, matchNumber: '__proto__', statusCode: '^constructor' }, names).stage, null);
    const [[, long]] = rowsOf({ A: { ...row, statusText: `(a${' '.repeat(100_000)}` } });
    assert.ok(long.statusText!.length <= 300);
  });

  it('dates a match with a countdown for a start in steps, so it does not change on every read', () => {
    const at = (now: number) => decodeList([['A', { ...row, startTime: '02h : 23m' }]], names, now)[0].startTime;
    assert.equal(at(NOW), '2026-12-29T09:30:00.000Z');
    assert.equal(at(NOW + 60_000), at(NOW));
  });
});

describe('names for the list', () => {
  it('are asked for once, cleaned, and only for keys that are keys', async () => {
    const asked: unknown[] = [];
    const read = async (keys: object) => {
      asked.push(keys);
      return { t: [{ f_key: 'N1', n: 'New Side', sn: 'NEW' }], v: [{ f_key: 'N2', n: 'JB Marks Oval ,' }], s: [{ f_key: 'N3' }] };
    };
    const wanted = { t: ['N1', 'N1', '', 'not a key'], v: ['N2'], s: ['N3'], p: [] };
    const { names } = await resolveNames(wanted, read);
    assert.deepEqual(asked, [{ t: ['N1'], v: ['N2'], s: ['N3'], p: [], u: [] }]);
    assert.deepEqual(names.t.get('N1'), { name: 'New Side', shortName: 'NEW' });
    assert.equal(names.v.get('N2')?.name, 'JB Marks Oval');
    assert.equal(names.s.has('N3'), false);

    assert.equal((await resolveNames(wanted, read)).names.t.get('N1')?.shortName, 'NEW');
    assert.equal(asked.length, 1);
  });

  it('hold back a match with an unnamed side, never much of the list, while they cannot be read, and are not asked for at once again', async (t) => {
    t.mock.method(console, 'warn', () => {});
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const rowOf = (team1Key: string): RawMatch => ({ team1Key, team2Key: 'K2', packedState: 0 });
    await resolveNames({ t: ['K1', 'K2'], v: [], s: [], p: [] }, async () => ({ t: [{ f_key: 'K1', n: 'One' }, { f_key: 'K2', n: 'Two' }] }));
    let asked = 0;
    const failing = async () => {
      asked++;
      throw new Error('busy');
    };
    const known = Array.from({ length: 9 }, (_, i): [string, RawMatch] => [`A${i}`, rowOf('K1')]);
    const rows: Array<[string, RawMatch]> = [...known, ['B', rowOf('K9')]];
    for (let i = 0; i < 3; i++) assert.deepEqual((await nameRows(rows, failing)).rows, known);
    assert.equal(asked, 1);
    await assert.rejects(nameRows([...rows, ['C', rowOf('K9')]], failing), 'two of eleven');
    await assert.rejects(nameRows([['B', rowOf('K9')]], failing));

    t.mock.timers.tick(10_000);
    const back = await nameRows(rows, async () => ({ t: [{ f_key: 'K9', n: 'Nine' }, null as never] }));
    assert.equal(back.rows.length, 10);
  });
});
