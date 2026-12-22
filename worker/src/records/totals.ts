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

/** Every player's totals over the matches given, oldest first so the team is the latest one. */
export function addUp(matches: PlayerMatch[][]): Totals[] {
  const all = new Map<string, Totals>();
  for (const lines of matches) {
    for (const p of lines) {
      const t = all.get(p.player);
      if (!t) {
        all.set(p.player, { ...p, matches: 1 });
        continue;
      }
      const hadBowled = t.bowlInns > 0;
      t.matches += 1;
      if (p.team) t.team = p.team;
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
  return [...all.values()];
}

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

export function rankYear(matches: PlayerMatch[][]): YearLists {
  const totals = addUp(matches);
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
  return { matches: matches.length, batting, bowling };
}
