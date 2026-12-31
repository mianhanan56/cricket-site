// A year's player totals and its ranked lists, in the row shape /records/top already sends.
import type { PlayerMatch } from './card';

const NUMBERS = [
  'inns',
  'notOuts',
  'runs',
  'balls',
  'ballsRuns',
  'fours',
  'sixes',
  'high',
  'hundreds',
  'fifties',
  'bowlInns',
  'bowlBalls',
  'bowlRuns',
  'wickets',
  'maidens',
  'fiveWickets',
  'bestWickets',
  'bestRuns',
] as const;

type Packed = [string, string, number, ...number[]];

/** A match's lines as stored: [player, team, highNotOut, ...NUMBERS]. */
export const packMatch = (lines: PlayerMatch[]): string =>
  JSON.stringify(lines.map((p): Packed => [p.player, p.team, p.highNotOut ? 1 : 0, ...NUMBERS.map((k) => p[k])]));

export function unpackMatch(text: string): PlayerMatch[] {
  const rows = JSON.parse(text) as Packed[];
  return rows.map(([player, team, notOut, ...nums]) => {
    const p = { player, team, highNotOut: notOut === 1 } as PlayerMatch;
    NUMBERS.forEach((k, i) => (p[k] = nums[i] ?? 0));
    return p;
  });
}

interface Totals extends PlayerMatch {
  matches: number;
}

/**
 * Players' totals, a match at a time, so a long run of matches never has to be held at once. Each
 * player's team is the one from their latest match by `at`.
 */
export class Tally {
  private readonly all = new Map<string, Totals & { at: number }>();
  matches = 0;

  add(lines: PlayerMatch[], at: number): void {
    this.matches += 1;
    for (const p of lines) {
      const t = this.all.get(p.player);
      if (!t) {
        this.all.set(p.player, { ...p, matches: 1, at });
        continue;
      }
      const hadBowled = t.bowlInns > 0;
      t.matches += 1;
      if (p.team && at >= t.at) {
        t.team = p.team;
        t.at = at;
      }
      for (const k of NUMBERS) if (k !== 'high' && k !== 'bestWickets' && k !== 'bestRuns') t[k] += p[k];
      if (p.inns && (p.high > t.high || (p.high === t.high && p.highNotOut))) {
        t.high = p.high;
        t.highNotOut = p.highNotOut;
      }
      if (p.bowlInns && (!hadBowled || p.bestWickets > t.bestWickets || (p.bestWickets === t.bestWickets && p.bestRuns < t.bestRuns))) {
        t.bestWickets = p.bestWickets;
        t.bestRuns = p.bestRuns;
      }
    }
  }

  totals(): Totals[] {
    return [...this.all.values()];
  }
}

const addUpTally = (matches: PlayerMatch[][]) => {
  const tally = new Tally();
  matches.forEach((lines, i) => tally.add(lines, i));
  return tally;
};

/** Every player's totals over the matches given, oldest first so the team is the latest one. */
export const addUp = (matches: PlayerMatch[][]): Totals[] => addUpTally(matches).totals();

const round = (x: number) => Math.round(x * 100) / 100;

export interface BattingRow {
  player: string;
  team: string;
  matches: number;
  innings: number;
  notOuts: number;
  runs: number;
  highScore: number;
  highScoreNotOut: boolean;
  average: number | null;
  strikeRate: number | null;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
}

export interface BowlingRow {
  player: string;
  team: string;
  matches: number;
  innings: number;
  balls: number;
  runs: number;
  wickets: number;
  bestBowling: string;
  average: number | null;
  strikeRate: number | null;
  economy: number | null;
  fiveWickets: number;
}

const battingRow = (t: Totals): BattingRow => ({
  player: t.player,
  team: t.team,
  matches: t.matches,
  innings: t.inns,
  notOuts: t.notOuts,
  runs: t.runs,
  highScore: t.high,
  highScoreNotOut: t.highNotOut,
  average: t.inns > t.notOuts ? round(t.runs / (t.inns - t.notOuts)) : null,
  strikeRate: t.balls ? round((t.ballsRuns / t.balls) * 100) : null,
  hundreds: t.hundreds,
  fifties: t.fifties,
  fours: t.fours,
  sixes: t.sixes,
});

const bowlingRow = (t: Totals): BowlingRow => ({
  player: t.player,
  team: t.team,
  matches: t.matches,
  innings: t.bowlInns,
  balls: t.bowlBalls,
  runs: t.bowlRuns,
  wickets: t.wickets,
  bestBowling: `${t.bestWickets}/${t.bestRuns}`,
  average: t.wickets ? round(t.bowlRuns / t.wickets) : null,
  strikeRate: t.wickets ? round(t.bowlBalls / t.wickets) : null,
  economy: t.bowlBalls ? round(t.bowlRuns / (t.bowlBalls / 6)) : null,
  fiveWickets: t.fiveWickets,
});

/** The lists a year serves, by the same `type` codes as /records/top. Top 100 each. */
export const LIST_SIZE = 100;
const BATTING_LISTS: Record<number, (t: Totals) => number> = {
  0: (t) => t.runs,
  2: (t) => t.fifties,
  3: (t) => t.sixes,
  4: (t) => t.fours,
  6: (t) => t.hundreds,
};

export interface YearLists {
  matches: number;
  batting: Record<string, BattingRow[]>;
  bowling: Record<string, BowlingRow[]>;
}

export const rankYear = (matches: PlayerMatch[][]): YearLists => rankTally(addUpTally(matches));

/** A tally's ranked lists. */
export function rankTally(tally: Tally): YearLists {
  const totals = tally.totals();
  const batting: Record<string, BattingRow[]> = {};
  for (const [type, value] of Object.entries(BATTING_LISTS)) {
    batting[type] = totals
      .filter((t) => value(t) > 0)
      .sort((a, b) => value(b) - value(a) || b.runs - a.runs || a.inns - b.inns || a.player.localeCompare(b.player))
      .slice(0, LIST_SIZE)
      .map(battingRow);
  }
  const bowling = {
    1: totals
      .filter((t) => t.wickets > 0)
      .sort((a, b) => b.wickets - a.wickets || a.bowlRuns - b.bowlRuns || a.player.localeCompare(b.player))
      .slice(0, LIST_SIZE)
      .map(bowlingRow),
  };
  return { matches: tally.matches, batting, bowling };
}

/** A counted match as stored, for the lists that rank single innings. */
export interface YearMatch {
  key: string;
  format: number;
  t: number;
  t1: string;
  t2: string;
  lines: PlayerMatch[];
}

interface Performance {
  player: string;
  team: string;
  opponent: string;
  match: string;
  /** 1 the player's better innings of the match, 2 the other: tells apart two alike. */
  nth: 1 | 2;
  format: number;
  /** Local start date, "2019-11-29". */
  date: string;
}

export interface InningsRow extends Performance {
  runs: number;
  notOut: boolean;
  /** Null in a match the player batted twice in: only the two innings' sum is stored. */
  balls: number | null;
  fours: number | null;
  sixes: number | null;
}

export interface FiguresRow extends Performance {
  wickets: number;
  runs: number;
  /** Null when the player bowled in two innings, as for batting. */
  balls: number | null;
}

// Only the start's instant is stored. UTC+5 gives the local date everywhere from New Zealand to
// England; a night game in the Americas can read a day late.
const DATE_SHIFT_MS = 5 * 60 * 60_000;

function dateIn(year: number, t: number): string {
  const day = new Date(t + DATE_SHIFT_MS).toISOString().slice(0, 10);
  const of = Number(day.slice(0, 4));
  return of < year ? `${year}-01-01` : of > year ? `${year}-12-31` : day;
}

const performance = (m: YearMatch, p: PlayerMatch, year: number): Performance => ({
  player: p.player,
  team: p.team,
  opponent: p.team === m.t1 ? m.t2 : p.team === m.t2 ? m.t1 : '',
  match: m.key,
  nth: 1,
  format: m.format,
  date: dateIn(year, m.t),
});

const earlier = (a: Performance, b: Performance) =>
  a.date.localeCompare(b.date) || a.match.localeCompare(b.match) || a.player.localeCompare(b.player);

/** The year's highest scores, an innings a row. A Test's second innings is the match total less the best. */
export function highScores(matches: YearMatch[], year: number): InningsRow[] {
  const rows: InningsRow[] = [];
  for (const m of matches) {
    for (const p of m.lines) {
      if (!p.inns) continue;
      const by = performance(m, p, year);
      const once = p.inns === 1;
      rows.push({ ...by, runs: p.high, notOut: p.highNotOut, balls: once ? p.balls || null : null, fours: once ? p.fours : null, sixes: once ? p.sixes : null });
      if (p.inns === 2)
        rows.push({ ...by, nth: 2, runs: p.runs - p.high, notOut: p.notOuts > (p.highNotOut ? 1 : 0), balls: null, fours: null, sixes: null });
    }
  }
  return rows
    .filter((r) => r.runs > 0)
    .sort((a, b) => b.runs - a.runs || Number(b.notOut) - Number(a.notOut) || earlier(a, b))
    .slice(0, LIST_SIZE);
}

/** The year's best bowling figures, an innings a row. */
export function bestBowling(matches: YearMatch[], year: number): FiguresRow[] {
  const rows: FiguresRow[] = [];
  for (const m of matches) {
    for (const p of m.lines) {
      if (!p.bowlInns) continue;
      const by = performance(m, p, year);
      rows.push({ ...by, wickets: p.bestWickets, runs: p.bestRuns, balls: p.bowlInns === 1 ? p.bowlBalls || null : null });
      if (p.bowlInns === 2) rows.push({ ...by, nth: 2, wickets: p.wickets - p.bestWickets, runs: p.bowlRuns - p.bestRuns, balls: null });
    }
  }
  return rows
    .filter((r) => r.wickets > 0)
    .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs || earlier(a, b))
    .slice(0, LIST_SIZE);
}

/** One meeting of two sides; `lines` is null until its card is in. */
export interface RivalryMeeting {
  key: string;
  format: number;
  t: number;
  t1: string;
  t2: string;
  result: string | null;
  lines: PlayerMatch[] | null;
}

export const RIVALRY_LEADERS = 5;

/**
 * The meetings as sent (newest first, without their lines), and the leading run scorers and
 * wicket takers per format and for all three together (-1).
 */
export function rankRivalry(meetings: RivalryMeeting[]) {
  const leaders: Record<string, { batting: BattingRow[]; bowling: BowlingRow[] }> = {};
  for (const format of [3, 1, 2, -1]) {
    const counted = meetings
      .filter((m) => m.lines && (format === -1 || m.format === format))
      .sort((a, b) => a.t - b.t)
      .map((m) => m.lines!);
    if (!counted.length) continue;
    const totals = addUp(counted);
    leaders[format] = {
      batting: totals
        .filter((t) => t.runs > 0)
        .sort((a, b) => b.runs - a.runs || a.inns - b.inns || a.player.localeCompare(b.player))
        .slice(0, RIVALRY_LEADERS)
        .map(battingRow),
      bowling: totals
        .filter((t) => t.wickets > 0)
        .sort((a, b) => b.wickets - a.wickets || a.bowlRuns - b.bowlRuns || a.player.localeCompare(b.player))
        .slice(0, RIVALRY_LEADERS)
        .map(bowlingRow),
    };
  }
  return { meetings: meetings.map(({ key, format, t, t1, t2, result }) => ({ key, format, t, t1, t2, result })), leaders };
}

/**
 * One player's part in the meetings: their totals per format and for all three (-1), and each
 * match they played, newest first. A match whose card isn't read yet can't say, so it is left out.
 */
export function playerInRivalry(meetings: RivalryMeeting[], player: string) {
  const played = meetings.flatMap((m) => {
    const line = m.lines?.find((l) => l.player === player);
    return line ? [{ m, line }] : [];
  });
  const totals: Record<string, { batting: BattingRow | null; bowling: BowlingRow | null }> = {};
  for (const format of [3, 1, 2, -1]) {
    const lines = played
      .filter(({ m }) => format === -1 || m.format === format)
      .sort((a, b) => a.m.t - b.m.t)
      .map(({ line }) => [line]);
    if (!lines.length) continue;
    const [t] = addUp(lines);
    totals[format] = {
      batting: t.inns ? battingRow(t) : null,
      bowling: t.bowlInns || t.wickets ? bowlingRow(t) : null,
    };
  }
  return {
    key: player,
    totals,
    matches: played.map(({ m, line: l }) => ({
      key: m.key,
      format: m.format,
      t: m.t,
      result: m.result,
      innings: l.inns,
      notOuts: l.notOuts,
      runs: l.runs,
      balls: l.balls,
      bowlInnings: l.bowlInns,
      bowlBalls: l.bowlBalls,
      bowlRuns: l.bowlRuns,
      wickets: l.wickets,
    })),
  };
}
