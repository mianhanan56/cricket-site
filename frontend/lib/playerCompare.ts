// Player comparison: which formats a set of profiles can be compared in, and the stat rows for one.
import type { PlayerBattingCareer, PlayerBowlingCareer, PlayerProfile } from '@/types';
import { isKey } from './api';
import { pickParam } from './queryParams';

export const COMPARE_MAX = 3;

export type CompareLevel = 'international' | 'domestic';
export const COMPARE_LEVELS: readonly CompareLevel[] = ['international', 'domestic'];

export const readCompareQuery = (q: URLSearchParams) => ({
  p: parsePlayerIds(q.get('p')).join(','),
  level: pickParam<CompareLevel>(q.get('level'), COMPARE_LEVELS, 'international'),
  format: /^[a-z0-9-]{1,24}$/.test(q.get('format') ?? '') ? (q.get('format') as string) : '',
});
export const COMPARE_QUERY_DEFAULTS = { p: '', level: 'international', format: '' };

/** Ids from `?p=`, in order, without repeats or anything that is not a player key. */
export function parsePlayerIds(raw: string | null | undefined): string[] {
  const ids = (raw ?? '').split(',').map((s) => s.trim()).filter(isKey);
  return [...new Set(ids)].slice(0, COMPARE_MAX);
}

export const formatSlug = (label: string) =>
  label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Rows the upstream lists for every competition a player was named in, played or not.
const playedBatting = (p: PlayerProfile) => p.batting.filter((r) => r.matches > 0 && !r.partOf);
const playedBowling = (p: PlayerProfile) => p.bowling.filter((r) => (r.innings > 0 || r.wickets > 0) && !r.partOf);

export interface CompareFormat {
  slug: string;
  label: string;
  /** Players who have played it. */
  players: number;
  matches: number;
}

const INTERNATIONAL_ORDER = ['Test', 'ODI', 'T20I'];

/** The formats at one level that any of the players has played: Test/ODI/T20I first, then by matches. */
export function compareFormats(players: PlayerProfile[], level: CompareLevel): CompareFormat[] {
  const international = level === 'international';
  const byLabel = new Map<string, CompareFormat>();
  for (const p of players) {
    const mine = new Map<string, number>();
    for (const r of [...playedBatting(p), ...playedBowling(p)]) {
      if (r.international !== international) continue;
      mine.set(r.format, Math.max(mine.get(r.format) ?? 0, r.matches));
    }
    for (const [label, matches] of mine) {
      const f = byLabel.get(label) ?? { slug: formatSlug(label), label, players: 0, matches: 0 };
      f.players += 1;
      f.matches += matches;
      byLabel.set(label, f);
    }
  }
  const rank = (label: string) => {
    const i = INTERNATIONAL_ORDER.indexOf(label);
    return i < 0 ? INTERNATIONAL_ORDER.length : i;
  };
  return [...byLabel.values()].sort((a, b) => rank(a.label) - rank(b.label) || b.matches - a.matches);
}

/** The format to open on: the one most of the players share, then the most played. */
export function defaultFormat(formats: CompareFormat[]): CompareFormat | null {
  return [...formats].sort((a, b) => b.players - a.players || b.matches - a.matches)[0] ?? null;
}

type Better = 'high' | 'low' | null;

export interface StatRow<R> {
  label: string;
  /** What is compared; null when the player has no figure for it. */
  value: (row: R) => number | null;
  show: (row: R) => string;
  better: Better;
}

const count = (n: number) => n.toLocaleString('en-GB');
const rate = (n: number) => (n > 0 ? n.toFixed(2) : '—');
const positive = (n: number) => (n > 0 ? n : null);

/** "5/23" or "5-23" as one number that sorts more wickets first, then fewer runs. */
export function figuresScore(best: string | null): number | null {
  const [wickets, runs] = (best ?? '').split(/[/-]/).map(Number);
  return Number.isFinite(wickets) && Number.isFinite(runs) ? wickets * 1000 - runs : null;
}

export const BATTING_ROWS: StatRow<PlayerBattingCareer>[] = [
  { label: 'Matches', value: (r) => r.matches, show: (r) => count(r.matches), better: 'high' },
  { label: 'Innings', value: (r) => r.innings, show: (r) => count(r.innings), better: 'high' },
  { label: 'Runs', value: (r) => r.runs, show: (r) => count(r.runs), better: 'high' },
  { label: 'Highest', value: (r) => (r.innings ? r.highScore : null), show: (r) => (r.innings ? String(r.highScore) : '—'), better: 'high' },
  { label: 'Average', value: (r) => positive(r.average), show: (r) => rate(r.average), better: 'high' },
  { label: 'Strike rate', value: (r) => positive(r.strikeRate), show: (r) => rate(r.strikeRate), better: 'high' },
  { label: '100s', value: (r) => r.hundreds, show: (r) => count(r.hundreds), better: 'high' },
  { label: '50s', value: (r) => r.fifties, show: (r) => count(r.fifties), better: 'high' },
  { label: '4s', value: (r) => r.fours, show: (r) => count(r.fours), better: 'high' },
  { label: '6s', value: (r) => r.sixes, show: (r) => count(r.sixes), better: 'high' },
  // More innings means more ducks, so no side is marked ahead on it.
  { label: 'Ducks', value: (r) => r.ducks, show: (r) => (r.ducks === null ? '—' : count(r.ducks)), better: null },
];

export const BOWLING_ROWS: StatRow<PlayerBowlingCareer>[] = [
  { label: 'Matches', value: (r) => r.matches, show: (r) => count(r.matches), better: 'high' },
  { label: 'Innings', value: (r) => r.innings, show: (r) => count(r.innings), better: 'high' },
  { label: 'Wickets', value: (r) => r.wickets, show: (r) => count(r.wickets), better: 'high' },
  { label: 'Best', value: (r) => figuresScore(r.best), show: (r) => r.best ?? '—', better: 'high' },
  { label: 'Average', value: (r) => positive(r.average), show: (r) => rate(r.average), better: 'low' },
  { label: 'Economy', value: (r) => positive(r.economy), show: (r) => rate(r.economy), better: 'low' },
  { label: 'Strike rate', value: (r) => positive(r.strikeRate), show: (r) => rate(r.strikeRate), better: 'low' },
  { label: '3-wkt hauls', value: (r) => r.threeWickets, show: (r) => count(r.threeWickets), better: 'high' },
  { label: '5-wkt hauls', value: (r) => r.fiveWickets, show: (r) => count(r.fiveWickets), better: 'high' },
];

/** One player's row for the format, or null when they have not played it. */
export function battingIn(p: PlayerProfile, level: CompareLevel, label: string) {
  return playedBatting(p).find((r) => r.format === label && r.international === (level === 'international')) ?? null;
}

export function bowlingIn(p: PlayerProfile, level: CompareLevel, label: string) {
  return playedBowling(p).find((r) => r.format === label && r.international === (level === 'international')) ?? null;
}

/**
 * Which columns lead a row: the best value among two or more figures. Nobody leads when
 * every figure is the same.
 */
export function leaders(values: Array<number | null>, better: Better): boolean[] {
  const known = values.filter((v): v is number => v !== null);
  if (!better || known.length < 2) return values.map(() => false);
  const best = better === 'high' ? Math.max(...known) : Math.min(...known);
  if (known.every((v) => v === best)) return values.map(() => false);
  return values.map((v) => v === best);
}
