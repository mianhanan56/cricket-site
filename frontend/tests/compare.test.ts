import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PlayerBattingCareer, PlayerBowlingCareer, PlayerFormEntry, PlayerProfile } from '../types';
import {
  compareFormats,
  compareTitle,
  compareRows,
  defaultFormat,
  formFigure,
  missingNote,
  modeQuery,
  opponentOf,
  pickedFormats,
  readCompareQuery,
  recentIn,
  roleChange,
  rolesOf,
  swapQuery,
  kindOf,
  modeOf,
  type CompareQuery,
} from '../lib/compare';

const bat = (format: string, extra: Partial<PlayerBattingCareer> = {}): PlayerBattingCareer => ({
  format,
  international: true,
  partOf: null,
  matches: 20,
  innings: 30,
  runs: 1200,
  hundreds: 3,
  fifties: 6,
  highScore: 150,
  strikeRate: 60,
  average: 45,
  fours: 120,
  sixes: 10,
  ducks: 2,
  highScoreMatchId: null,
  ...extra,
});

const bowl = (format: string, extra: Partial<PlayerBowlingCareer> = {}): PlayerBowlingCareer => ({
  format,
  international: true,
  partOf: null,
  matches: 20,
  innings: 35,
  wickets: 80,
  economy: 3.2,
  average: 25,
  best: '6/40',
  threeWickets: 8,
  fiveWickets: 4,
  strikeRate: 48,
  ...extra,
});

const form = (figures: string, format: string, extra: Partial<PlayerFormEntry> = {}): PlayerFormEntry => ({
  figures,
  notOut: false,
  fixture: 'ENG vs SA',
  format,
  matchId: 'm1',
  date: '2026-12-26T00:00:00Z',
  ...extra,
});

const player = (id: string, extra: Partial<PlayerProfile> = {}): PlayerProfile => ({
  id,
  name: `Player ${id}`,
  image: null,
  role: 'Batter',
  gender: 'Male',
  dateOfBirth: null,
  age: null,
  birthPlace: null,
  height: null,
  nationality: null,
  bats: null,
  bowls: null,
  popularShot: null,
  teams: [],
  countryKey: null,
  countryShortName: null,
  instagram: null,
  twitter: null,
  rankings: [],
  batting: [],
  bowling: [],
  recentBatting: [],
  recentBowling: [],
  debuts: [],
  formatCodes: [],
  ...extra,
});

const row = (rows: ReturnType<typeof compareRows>, label: string) => {
  const r = rows.find((x) => x.label === label);
  assert.ok(r, label);
  return r.cells.map((c) => `${c.text}${c.better ? '!' : ''}`);
};

describe('compare query', () => {
  const q = (s: string) => readCompareQuery(new URLSearchParams(s));

  it('reads a link from before the modes as batter v bowler', () => {
    assert.deepEqual(q('bat=1IG&bowl=B4&format=test'), {
      mode: '',
      bat: '1IG',
      bowl: 'B4',
      a: '',
      b: '',
      format: 'test',
    });
  });

  it('reads a career mode and drops the matchup keys', () => {
    assert.deepEqual(q('mode=batters&a=1IG&b=2AB&bat=X1&format=t20i'), {
      mode: 'batters',
      bat: '',
      bowl: '',
      a: '1IG',
      b: '2AB',
      format: 't20i',
    });
  });

  it('keeps one player out of both slots, and refuses an unknown mode or format', () => {
    assert.equal(q('mode=bowlers&a=1IG&b=1IG').b, '');
    assert.equal(q('mode=bowlers&a=1IG&format=ipl').format, '');
    assert.equal(q('mode=bowlers&a=1IG&format=all').format, 'all');
    assert.equal(q('mode=keepers&a=1IG&bat=2AB').mode, '');
    assert.equal(q('mode=batters&a=<script>').a, '');
  });
});

describe('batters side by side', () => {
  const a = player('A', {
    batting: [
      bat('Test', { runs: 2981, average: 58.45, innings: 50, highScore: 317 }),
      bat('T20', { international: false }),
    ],
    rankings: [{ format: 'Test', position: 2, discipline: 'Batter' }],
  });
  const b = player('B', {
    batting: [bat('Test', { runs: 13543, average: 50.91, innings: 290, ducks: null }), bat('ODI')],
    rankings: [
      { format: 'Test', position: 1, discipline: 'Batter' },
      { format: 'Test', position: 9, discipline: 'All Rounder' },
    ],
  });

  it('bolds the better figure, and never a count that only measures a longer career', () => {
    const rows = compareRows('batters', 'Test', a, b);
    assert.deepEqual(row(rows, 'Runs'), ['2,981', '13,543!']);
    assert.deepEqual(row(rows, 'Average'), ['58.45!', '50.91']);
    assert.deepEqual(row(rows, 'High score'), ['317!', '150']);
    assert.deepEqual(row(rows, 'Matches'), ['20', '20']);
    assert.deepEqual(row(rows, 'Ducks'), ['2', '—']);
    assert.deepEqual(row(rows, 'ICC rank'), ['#2', '#1!']);
  });

  it('leaves a tie and a rate on a short career unbolded', () => {
    const short = player('C', {
      batting: [bat('Test', { innings: 3, average: 90, strikeRate: 95, runs: 270 })],
    });
    const rows = compareRows('batters', 'Test', short, b);
    assert.deepEqual(row(rows, 'Average'), ['90.00', '50.91']);
    assert.deepEqual(row(rows, 'Strike rate'), ['95.00', '60.00']);
    assert.deepEqual(row(rows, '6s'), ['10', '10']);
  });

  it('shows a dash for a format one has not played, with a line saying so', () => {
    const rows = compareRows('batters', 'ODI', a, b);
    assert.deepEqual(row(rows, 'Runs'), ['—', '1,200']);
    assert.equal(missingNote('batters', 'ODI', [a, b]), 'Player A hasn’t played ODIs');
    assert.equal(missingNote('batters', 'Test', [a, b]), null);
  });

  it('offers the international formats either played, and opens on the one both played most', () => {
    assert.deepEqual(compareFormats('batters', a, b), ['Test', 'ODI']);
    assert.equal(defaultFormat('batters', a, b), 'Test');
    assert.deepEqual(pickedFormats('batters', a, b, ''), ['Test']);
    assert.deepEqual(pickedFormats('batters', a, b, 'odi'), ['ODI']);
    assert.deepEqual(pickedFormats('batters', a, b, 'all'), ['Test', 'ODI']);
    // A format neither played falls back to the default.
    assert.deepEqual(pickedFormats('batters', a, b, 't20i'), ['Test']);
  });

  it('keeps a slice of a format (a World Cup inside ODIs) out', () => {
    const p = player('D', {
      batting: [bat('ODI', { partOf: 'ODI', runs: 999 })],
    });
    assert.deepEqual(compareFormats('batters', p, player('E')), []);
  });

  it('opens on the format with the most matches when they share none', () => {
    const t = player('T', { batting: [bat('Test', { matches: 5 })] });
    const o = player('O', { batting: [bat('ODI', { matches: 40 })] });
    assert.equal(defaultFormat('batters', t, o), 'ODI');
  });
});

describe('bowlers side by side', () => {
  const a = player('A', {
    bowling: [bowl('Test', { average: 22.1, economy: 3.4, best: '7/37', wickets: 330 })],
  });
  const b = player('B', {
    bowling: [
      bowl('Test', { average: 31.5, economy: 3.1, best: '7/37', wickets: 120 }),
      bowl('T20I', { innings: 0, wickets: 0 }),
    ],
  });

  it('takes lower as better for average and economy, and compares best figures by wickets then runs', () => {
    const rows = compareRows('bowlers', 'Test', a, b);
    assert.deepEqual(row(rows, 'Average'), ['22.10!', '31.50']);
    assert.deepEqual(row(rows, 'Economy'), ['3.40', '3.10!']);
    assert.deepEqual(row(rows, 'Best'), ['7/37', '7/37']);
    const c = player('C', { bowling: [bowl('Test', { best: '7/52' })] });
    assert.deepEqual(row(compareRows('bowlers', 'Test', a, c), 'Best'), ['7/37!', '7/52']);
    const d = player('D', { bowling: [bowl('Test', { best: '8/90' })] });
    assert.deepEqual(row(compareRows('bowlers', 'Test', a, d), 'Best'), ['7/37', '8/90!']);
  });

  it('does not count a format they never bowled in', () => {
    assert.deepEqual(compareFormats('bowlers', a, b), ['Test']);
    const c = player('C', { bowling: [bowl('T20I')] });
    assert.equal(missingNote('bowlers', 'T20I', [b, c]), 'Player B hasn’t bowled in T20Is');
  });

  it('needs ten wickets each before a rate is bolded', () => {
    const one = player('C', {
      bowling: [bowl('Test', { wickets: 1, average: 12, economy: 2, strikeRate: 24 })],
    });
    const rows = compareRows('bowlers', 'Test', one, a);
    assert.deepEqual(row(rows, 'Average'), ['12.00', '22.10']);
    assert.deepEqual(row(rows, 'Wickets'), ['1', '330!']);
  });
});

describe('recent innings', () => {
  const p = player('A', {
    recentBatting: [
      form('45 (60)', 'Test', { notOut: true }),
      form('12 (9)', 'T20'),
      form('80 (90)', 'ODI'),
      ...Array.from({ length: 12 }, () => form('1 (2)', 'Test')),
    ],
    recentBowling: [form('3-41', 'Test')],
  });

  it('keeps the innings in the formats shown, ten at most', () => {
    assert.equal(recentIn('batters', p, ['Test']).length, 10);
    assert.deepEqual(
      recentIn('batters', p, ['Test', 'ODI'])
        .slice(0, 2)
        .map((e) => e.figures),
      ['45 (60)', '80 (90)']
    );
    assert.deepEqual(
      recentIn('bowlers', p, ['Test']).map((e) => e.figures),
      ['3-41']
    );
    assert.deepEqual(recentIn('bowlers', p, ['ODI']), []);
  });

  it('marks a not-out on the runs and names the other side', () => {
    assert.equal(formFigure(p.recentBatting[0]), '45* (60)');
    assert.equal(formFigure(p.recentBowling[0]), '3-41');
    assert.equal(opponentOf('ENG vs SA'), 'SA');
    assert.equal(opponentOf('ENG'), '');
  });
});

const q = (mode: string, a: string, b: string, format = ''): CompareQuery => modeQuery(mode as never, [a, b], format);

describe('each side’s role', () => {
  it('names every pair of roles, the four old modes by their old names', () => {
    assert.deepEqual(rolesOf(''), ['batter', 'bowler']);
    assert.deepEqual(rolesOf('team-bowler'), ['team', 'bowler']);
    assert.equal(modeOf(['batter', 'batter']), 'batters');
    assert.equal(modeOf(['batter', 'team']), 'batter-team');
    assert.deepEqual(
      ['', 'batters', 'teams', 'bowler-batter', 'team-batter'].map((m) => kindOf(m as never)),
      ['matchup', 'careers', 'teams', 'matchup', 'player-team']
    );
    assert.equal(compareTitle('team-bowler'), 'Team vs Bowler');
  });

  it('keeps each side’s pick unless it turns from a player to a team or back', () => {
    // Bowler to batter: the same player, now compared as a batter.
    assert.deepEqual(roleChange(q('', 'BAT', 'BOWL', 'test'), 1, 'batter'), q('batters', 'BAT', 'BOWL', 'test'));
    assert.deepEqual(roleChange(q('', 'BAT', 'BOWL'), 1, 'team'), q('batter-team', 'BAT', ''));
    assert.deepEqual(roleChange(q('batter-team', 'BAT', 'Q'), 0, 'team'), q('teams', '', 'Q'));
    assert.deepEqual(roleChange(q('teams', 'Q', 'S'), 0, 'bowler'), q('bowler-team', '', 'S'));
    const same = q('batters', 'A', 'B');
    assert.equal(roleChange(same, 0, 'batter'), same);
  });

  it('swaps two players within their roles, and a player and a side with theirs', () => {
    assert.deepEqual(
      swapQuery(q('', 'BAT', 'BOWL', 'test')),
      q('', 'BOWL', 'BAT'),
      'a matchup’s format goes with the pair'
    );
    assert.deepEqual(swapQuery(q('batter-team', 'P', 'Q', 'odi')), q('team-batter', 'Q', 'P', 'odi'));
  });

  it('reads every pair from the URL, and a mode it doesn’t know as batter v bowler', () => {
    const r = readCompareQuery(new URLSearchParams('mode=team-bowler&a=Q&b=P&format=t20i'));
    assert.deepEqual([r.mode, r.a, r.b, r.format], ['team-bowler', 'Q', 'P', 't20i']);
    assert.equal(
      readCompareQuery(new URLSearchParams('mode=batter-team&a=O&b=O')).b,
      'O',
      'a player and a side may share a key'
    );
    assert.equal(readCompareQuery(new URLSearchParams('mode=team-team&bat=A')).bat, 'A');
    assert.equal(readCompareQuery(new URLSearchParams('mode=bowler-batter&a=A&b=B&format=ipl')).format, 'ipl');
  });

  it('writes only the new mode’s keys, and only a format it can read', () => {
    assert.deepEqual(modeQuery('batters', ['A', 'B'], 'test'), {
      mode: 'batters',
      bat: '',
      bowl: '',
      a: 'A',
      b: 'B',
      format: 'test',
    });
    assert.equal(modeQuery('bowlers', ['A', ''], 'ipl').format, '');
    assert.deepEqual(modeQuery('', ['A', 'A'], 'all'), {
      mode: '',
      bat: 'A',
      bowl: '',
      a: '',
      b: '',
      format: '',
    });
    assert.equal(modeQuery('', ['A', 'B'], 't20i').format, 't20i');
  });
});

describe('cells read aloud', () => {
  it('says Unranked for a player with figures but no rank, and nothing extra for a format not played', () => {
    const a = player('A', {
      batting: [bat('Test')],
      rankings: [{ format: 'Test', position: 4, discipline: 'Batter' }],
    });
    const b = player('B', { batting: [bat('Test')] });
    const rank = compareRows('batters', 'Test', a, b).find((r) => r.label === 'ICC rank');
    assert.equal(rank?.cells[1].spoken, 'Unranked');
    const odi = compareRows('batters', 'ODI', a, player('C', { batting: [bat('ODI')] })).find(
      (r) => r.label === 'ICC rank'
    );
    assert.equal(odi?.cells[0].spoken, undefined);
  });
});

describe('World Cup form', () => {
  it('counts a World Cup ODI innings as an ODI', () => {
    const p = player('A', {
      recentBatting: [form('88 (90)', 'WC ODI'), form('10 (12)', 'Test')],
    });
    assert.deepEqual(
      recentIn('batters', p, ['ODI']).map((e) => e.figures),
      ['88 (90)']
    );
  });
});

describe('Teams mode', () => {
  it('reads two teams and a format from the URL', () => {
    const q = readCompareQuery(new URLSearchParams('mode=teams&a=Q&b=S&format=odi'));
    assert.deepEqual([q.mode, q.a, q.b, q.format], ['teams', 'Q', 'S', 'odi']);
    assert.equal(readCompareQuery(new URLSearchParams('mode=teams&a=Q&b=Q')).b, '');
    assert.equal(readCompareQuery(new URLSearchParams('mode=teams&a=Q&format=nope')).format, '');
  });

  it('keeps both sides and the format', () => {
    assert.deepEqual(modeQuery('teams', ['Q', 'S'], 'all'), {
      mode: 'teams',
      bat: '',
      bowl: '',
      a: 'Q',
      b: 'S',
      format: 'all',
    });
  });
});
