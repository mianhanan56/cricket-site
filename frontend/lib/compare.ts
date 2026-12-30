// Batters and Bowlers on /players/compare: two international careers side by side, from the profiles alone.
import type { PlayerBattingCareer, PlayerBowlingCareer, PlayerFormEntry, PlayerProfile } from '@/types';
import { isKey } from './api';
import { formatSlug, readMatchupQuery } from './matchup';

export type CompareMode = '' | 'batters' | 'bowlers' | 'teams';
export type CareerMode = 'batters' | 'bowlers';

export const COMPARE_FORMATS = ['Test', 'ODI', 'T20I'] as const;
export type CompareFormat = (typeof COMPARE_FORMATS)[number];

/** `mode` empty is batter v bowler (`bat`, `bowl`), so links shared before the modes keep working. */
export const COMPARE_QUERY_DEFAULTS = {
  mode: '',
  bat: '',
  bowl: '',
  a: '',
  b: '',
  format: '',
};
export type CompareQuery = typeof COMPARE_QUERY_DEFAULTS;

const CAREER_FORMAT_SLUGS = new Set(['all', ...COMPARE_FORMATS.map(formatSlug)]);
const keyParam = (raw: string | null) => (raw && isKey(raw) ? raw : '');

export function readCompareQuery(q: URLSearchParams): CompareQuery {
  const mode = q.get('mode');
  if (mode !== 'batters' && mode !== 'bowlers' && mode !== 'teams') return { ...COMPARE_QUERY_DEFAULTS, ...readMatchupQuery(q) };
  const a = keyParam(q.get('a'));
  const b = keyParam(q.get('b'));
  const format = q.get('format') ?? '';
  return {
    ...COMPARE_QUERY_DEFAULTS,
    mode,
    a,
    b: b === a ? '' : b,
    format: CAREER_FORMAT_SLUGS.has(format) ? format : '',
  };
}

export const careerMode = (mode: string): CareerMode | null => (mode === 'batters' || mode === 'bowlers' ? mode : null);

export type Pair = [string, string];

/** Who comes along to a mode not visited yet: the batter to Batters, the bowler to Bowlers. No one to or from Teams. */
export function carriedPair(from: CompareMode, to: CompareMode, [first, second]: Pair): Pair {
  if (from === 'teams' || to === 'teams') return ['', ''];
  if (from && to) return [first, second];
  if (!from) return [to === 'bowlers' ? second : first, ''];
  // A lone player in either slot comes along.
  const one = first || second;
  return from === 'bowlers' ? ['', one] : [one, ''];
}

/** The whole query for a mode: the other mode's keys cleared, and only a format it can read kept. */
export function modeQuery(mode: CompareMode, [first, second]: Pair, format: string): CompareQuery {
  const kept = mode ? (CAREER_FORMAT_SLUGS.has(format) ? format : '') : format === 'all' ? '' : format;
  const pair = {
    [mode ? 'a' : 'bat']: first,
    [mode ? 'b' : 'bowl']: second === first ? '' : second,
  };
  return { ...COMPARE_QUERY_DEFAULTS, mode, format: kept, ...pair };
}

const battingIn = (p: PlayerProfile, format: CompareFormat): PlayerBattingCareer | null => {
  const row = p.batting.find((r) => r.international && !r.partOf && r.format === format);
  return row && row.matches > 0 ? row : null;
};

const bowlingIn = (p: PlayerProfile, format: CompareFormat): PlayerBowlingCareer | null => {
  const row = p.bowling.find((r) => r.international && !r.partOf && r.format === format);
  return row && (row.innings > 0 || row.wickets > 0) ? row : null;
};

const playedIn = (mode: CareerMode, p: PlayerProfile, format: CompareFormat) =>
  mode === 'batters' ? battingIn(p, format) !== null : bowlingIn(p, format) !== null;

const matchesIn = (p: PlayerProfile, format: CompareFormat) =>
  Math.max(battingIn(p, format)?.matches ?? 0, bowlingIn(p, format)?.matches ?? 0);

/** The formats at least one of them has figures in. */
export const compareFormats = (mode: CareerMode, a: PlayerProfile, b: PlayerProfile): CompareFormat[] =>
  COMPARE_FORMATS.filter((f) => playedIn(mode, a, f) || playedIn(mode, b, f));

/** With none picked: the format both played most, else the one with the most matches between them. */
export function defaultFormat(mode: CareerMode, a: PlayerProfile, b: PlayerProfile): CompareFormat | null {
  const offered = compareFormats(mode, a, b);
  const both = offered.filter((f) => playedIn(mode, a, f) && playedIn(mode, b, f));
  const pool = both.length ? both : offered;
  return pool.reduce<CompareFormat | null>(
    (best, f) =>
      best === null || matchesIn(a, f) + matchesIn(b, f) > matchesIn(a, best) + matchesIn(b, best) ? f : best,
    null
  );
}

/** The formats a `format` slug stands for: one, or every one offered for "all". */
export function pickedFormats(mode: CareerMode, a: PlayerProfile, b: PlayerProfile, slug: string): CompareFormat[] {
  const offered = compareFormats(mode, a, b);
  if (slug === 'all') return offered;
  const picked = offered.find((f) => formatSlug(f) === slug) ?? defaultFormat(mode, a, b);
  return picked ? [picked] : [];
}

export interface CompareCell {
  text: string;
  better: boolean;
  /** Read out in place of a bare dash. */
  spoken?: string;
}

export interface CompareRow {
  label: string;
  cells: [CompareCell, CompareCell];
}

type Value = number | null;
type Better = 'higher' | 'lower' | null;

interface RowSpec<C> {
  label: string;
  value: (c: C, rank: number | null) => Value;
  show?: (v: number, c: C) => string;
  better: Better;
  /** A rate: only compared when both have enough of a career for it to mean something. */
  rate?: boolean;
  none?: string;
}

/** Below these a rate is a sample, not a career: one wicket for 12 does not beat Rabada. */
export const MIN_INNINGS = 10;
export const MIN_WICKETS = 10;

const two = (v: number) => v.toFixed(2);
const rateOrNone = (v: number) => (v > 0 ? v : null);
const rank: RowSpec<unknown> = {
  label: 'ICC rank',
  value: (_, r) => r,
  show: (v) => `#${v}`,
  better: 'lower',
  none: 'Unranked',
};

const BATTING: RowSpec<PlayerBattingCareer>[] = [
  { label: 'Matches', value: (c) => c.matches, better: null },
  { label: 'Innings', value: (c) => c.innings, better: null },
  { label: 'Runs', value: (c) => c.runs, better: 'higher' },
  {
    label: 'Average',
    value: (c) => rateOrNone(c.average),
    show: two,
    better: 'higher',
    rate: true,
  },
  {
    label: 'Strike rate',
    value: (c) => rateOrNone(c.strikeRate),
    show: two,
    better: 'higher',
    rate: true,
  },
  { label: '100s', value: (c) => c.hundreds, better: 'higher' },
  { label: '50s', value: (c) => c.fifties, better: 'higher' },
  {
    label: 'High score',
    value: (c) => (c.innings > 0 ? c.highScore : null),
    better: 'higher',
  },
  { label: '4s', value: (c) => c.fours, better: 'higher' },
  { label: '6s', value: (c) => c.sixes, better: 'higher' },
  // A count that grows with innings played: more ducks is a longer career as often as a worse one.
  { label: 'Ducks', value: (c) => c.ducks, better: null },
  rank,
];

/** "5/23" as wickets and runs, ranked so a higher number is the better figure. */
function bestScore(best: string | null): number | null {
  const [wickets, runs] = (best ?? '').split(/[/-]/).map(Number);
  return Number.isFinite(wickets) && Number.isFinite(runs) && best ? wickets * 1000 - runs : null;
}

const BOWLING: RowSpec<PlayerBowlingCareer>[] = [
  { label: 'Matches', value: (c) => c.matches, better: null },
  { label: 'Wickets', value: (c) => c.wickets, better: 'higher' },
  {
    label: 'Average',
    value: (c) => rateOrNone(c.average),
    show: two,
    better: 'lower',
    rate: true,
  },
  {
    label: 'Economy',
    value: (c) => rateOrNone(c.economy),
    show: two,
    better: 'lower',
    rate: true,
  },
  {
    label: 'Strike rate',
    value: (c) => rateOrNone(c.strikeRate),
    show: two,
    better: 'lower',
    rate: true,
  },
  {
    label: 'Best',
    value: (c) => bestScore(c.best),
    show: (_, c) => c.best ?? '—',
    better: 'higher',
  },
  { label: '5-wicket hauls', value: (c) => c.fiveWickets, better: 'higher' },
  { label: '3-wicket hauls', value: (c) => c.threeWickets, better: 'higher' },
  rank,
];

const rankIn = (p: PlayerProfile, format: CompareFormat, mode: CareerMode) =>
  p.rankings.find((r) => r.format === format && r.discipline === (mode === 'batters' ? 'Batter' : 'Bowler'))
    ?.position ?? null;

function buildRows<C>(
  specs: RowSpec<C>[],
  careers: [C | null, C | null],
  ranks: [number | null, number | null],
  qualified: [boolean, boolean]
): CompareRow[] {
  return specs.map((spec) => {
    const values = careers.map((c, i) => (c ? spec.value(c, ranks[i]) : null)) as [Value, Value];
    const [x, y] = values;
    const comparable =
      spec.better !== null && x !== null && y !== null && x !== y && (!spec.rate || (qualified[0] && qualified[1]));
    const winner = comparable ? ((spec.better === 'higher') === x > y ? 0 : 1) : -1;
    const cells = values.map((v, i) => ({
      text: v === null ? '—' : spec.show ? spec.show(v, careers[i] as C) : v.toLocaleString('en-US'),
      better: winner === i,
      ...(v === null && careers[i] && spec.none ? { spoken: spec.none } : {}),
    })) as [CompareCell, CompareCell];
    return { label: spec.label, cells };
  });
}

export function compareRows(mode: CareerMode, format: CompareFormat, a: PlayerProfile, b: PlayerProfile): CompareRow[] {
  const ranks: [number | null, number | null] = [rankIn(a, format, mode), rankIn(b, format, mode)];
  if (mode === 'batters') {
    const careers: [PlayerBattingCareer | null, PlayerBattingCareer | null] = [
      battingIn(a, format),
      battingIn(b, format),
    ];
    return buildRows(
      BATTING,
      careers,
      ranks,
      [0, 1].map((i) => (careers[i]?.innings ?? 0) >= MIN_INNINGS) as [boolean, boolean]
    );
  }
  const careers: [PlayerBowlingCareer | null, PlayerBowlingCareer | null] = [
    bowlingIn(a, format),
    bowlingIn(b, format),
  ];
  return buildRows(
    BOWLING,
    careers,
    ranks,
    [0, 1].map((i) => (careers[i]?.wickets ?? 0) >= MIN_WICKETS) as [boolean, boolean]
  );
}

const FORMAT_PLURAL: Record<CompareFormat, string> = {
  Test: 'Tests',
  ODI: 'ODIs',
  T20I: 'T20Is',
};

/** "Root hasn't bowled in T20Is", for a side with no figures in the format; null when both have them. */
export function missingNote(
  mode: CareerMode,
  format: CompareFormat,
  players: [PlayerProfile, PlayerProfile]
): string | null {
  const missing = players.filter((p) => !playedIn(mode, p, format));
  if (missing.length !== 1) return null;
  const verb = mode === 'batters' ? 'played' : 'bowled in';
  return `${missing[0].name} hasn’t ${verb} ${FORMAT_PLURAL[format]}`;
}

export const FORM_LIMIT = 10;

/** A World Cup ODI is an ODI: the career tables count it inside ODIs too. */
const formOf = (format: string | null) => (format === 'WC ODI' ? 'ODI' : format);

/** Their latest innings in the formats shown, newest first. */
export function recentIn(
  mode: CareerMode,
  p: Pick<PlayerProfile, 'recentBatting' | 'recentBowling'>,
  formats: readonly CompareFormat[]
): PlayerFormEntry[] {
  const entries = mode === 'batters' ? p.recentBatting : p.recentBowling;
  return entries.filter((e) => formats.some((f) => f === formOf(e.format))).slice(0, FORM_LIMIT);
}

/** "PAK vs ENG", the player's side first: the side they played. */
export const opponentOf = (fixture: string) => fixture.split(/\s+vs?\s+/i)[1]?.trim() ?? '';

/** "22* (34)": the not-out mark on the runs, where a reader looks for it. */
export const formFigure = (e: PlayerFormEntry) => (e.notOut ? e.figures.replace(/^(\d+)/, '$1*') : e.figures);
