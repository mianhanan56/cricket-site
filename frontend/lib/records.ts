import { formatInZone, SERVER_ZONE } from './datetime';
import type { RecordFormat, RecordKind, RecordPeriod, RecordRow, RecordYears } from './api/records';

export interface RecordKindSpec {
  kind: RecordKind;
  slug: string;
  label: string;
  /** Column head for the ranked figure. */
  head: string;
  /** Unit under the leader's figure. */
  unit: string;
  /** Ranks single innings, which only the year lists have: no all-time page, no team pages. */
  yearOnly?: true;
}

export const RECORD_KINDS: RecordKindSpec[] = [
  { kind: 'RUNS', slug: 'most-runs', label: 'Most runs', head: 'Runs', unit: 'runs' },
  { kind: 'WICKETS', slug: 'most-wickets', label: 'Most wickets', head: 'Wkts', unit: 'wickets' },
  { kind: 'HUNDREDS', slug: 'most-hundreds', label: 'Most hundreds', head: '100s', unit: 'hundreds' },
  { kind: 'FIFTIES', slug: 'most-fifties', label: 'Most fifties', head: '50s', unit: 'fifties' },
  { kind: 'SIXES', slug: 'most-sixes', label: 'Most sixes', head: '6s', unit: 'sixes' },
  { kind: 'FOURS', slug: 'most-fours', label: 'Most fours', head: '4s', unit: 'fours' },
  { kind: 'HIGH_SCORES', slug: 'highest-scores', label: 'Highest scores', head: 'Score', unit: 'runs', yearOnly: true },
  { kind: 'BEST_BOWLING', slug: 'best-bowling', label: 'Best bowling', head: 'Figures', unit: 'figures', yearOnly: true },
];

export interface RecordFormatSpec {
  format: RecordFormat;
  slug: string;
  /** Switch label. */
  tab: string;
  /** One match of it. */
  single: string;
  /** "Most runs in …". */
  phrase: string;
}

export const RECORD_FORMATS: RecordFormatSpec[] = [
  { format: 'all', slug: 'all', tab: 'All', single: '', phrase: 'international cricket' },
  { format: 'test', slug: 'test', tab: 'Tests', single: 'Test', phrase: 'Tests' },
  { format: 'odi', slug: 'odi', tab: 'ODIs', single: 'ODI', phrase: 'ODIs' },
  { format: 't20i', slug: 't20i', tab: 'T20Is', single: 'T20I', phrase: 'T20Is' },
  { format: 't20', slug: 't20', tab: 'T20', single: 'T20', phrase: 'T20 cricket' },
];

/** The internationals always have an all-time list; T20 once the Worker has built it. */
export const hasAllTime = (years: RecordYears | null | undefined, format: RecordFormat) =>
  format !== 't20' || Boolean(years?.allTime?.includes('t20'));

/** T20 is offered once it has a list to show. */
export const formatOffered = (years: RecordYears | null | undefined, format: RecordFormat) =>
  format !== 't20' || hasAllTime(years, format) || Boolean(years?.t20?.length);

/** `all-time` or a four-digit year; whether that year is built is the Worker's to say. */
export function parsePeriod(slug: string): RecordPeriod | null {
  if (slug === 'all-time') return slug;
  return /^(18|19|20)\d\d$/.test(slug) ? Number(slug) : null;
}

export const periodLabel = (period: RecordPeriod) => (period === 'all-time' ? 'All-time' : String(period));

export const recordKindBySlug = (slug: string) => RECORD_KINDS.find((k) => k.slug === slug) ?? null;
export const recordFormatBySlug = (slug: string) => RECORD_FORMATS.find((f) => f.slug === slug) ?? null;

export interface RecordTeam {
  key: string;
  slug: string;
  name: string;
  shortName: string;
  /** Has played Tests; the others have no Test list. */
  tests: boolean;
}

const team = (key: string, name: string, shortName: string, tests = false): RecordTeam => ({
  key,
  slug: name.toLowerCase().replace(/ /g, '-'),
  name,
  shortName,
  tests,
});

/** The sides on the ICC ODI list. Fixed, so an outage can't take a team's pages down. */
export const RECORD_TEAMS: RecordTeam[] = [
  team('Y', 'Afghanistan', 'AFG', true),
  team('Q', 'Australia', 'AUS', true),
  team('W', 'Bangladesh', 'BAN', true),
  team('70', 'Canada', 'CAN'),
  team('S', 'England', 'ENG', true),
  team('O', 'India', 'IND', true),
  team('Z', 'Ireland', 'IRE', true),
  team('6X', 'Namibia', 'NAM'),
  team('19', 'Nepal', 'NEP'),
  team('12', 'Netherlands', 'NED'),
  team('R', 'New Zealand', 'NZ', true),
  team('15', 'Oman', 'OMA'),
  team('U', 'Pakistan', 'PAK', true),
  team('10', 'Scotland', 'SCO'),
  team('P', 'South Africa', 'SA', true),
  team('T', 'Sri Lanka', 'SL', true),
  team('11', 'United Arab Emirates', 'UAE'),
  team('CD', 'United States', 'USA'),
  team('V', 'West Indies', 'WI', true),
  team('X', 'Zimbabwe', 'ZIM', true),
];

/** No team lists in T20: a league side is no country. */
export const hasRecords = (t: RecordTeam, formatSlug: string) =>
  formatSlug !== 't20' && (t.tests || formatSlug !== 'test');

export const recordTeamBySlug = (slug: string) => RECORD_TEAMS.find((t) => t.slug === slug) ?? null;

export const recordsPath = (format: string, kind: string, period: RecordPeriod | string = 'all-time', teamSlug?: string) =>
  `/records/${format}/${kind}/${period}${teamSlug ? `/${teamSlug}` : ''}`;

/**
 * "Most runs in Tests, 2019", "Most runs by Pakistan players in Tests", "Most runs by Pakistan players".
 * "By … players", not "for": the upstream files a player under one side but counts the whole career
 * (Eoin Morgan's England total has his Ireland runs).
 */
export function recordsTitle(kind: RecordKindSpec, format: RecordFormatSpec, period: RecordPeriod, forTeam?: RecordTeam | null): string {
  const where = forTeam && format.format === 'all' ? '' : ` in ${format.phrase}`;
  return `${kind.label}${forTeam ? ` by ${forTeam.name} players` : ''}${where}${period === 'all-time' ? '' : `, ${period}`}`;
}

/** The period if the format has that year (no T20Is before 2005), else all-time, or the newest year for a year-only list. */
export const periodIn = (years: number[], period: string, yearOnly = false) =>
  years.includes(Number(period)) ? period : yearOnly && years.length ? String(years[0]) : 'all-time';

/** Window event sent before a menu changes page, so the table can save its loaded rows. */
export const RECORDS_LEAVE = 'records:leave';

export const RECORDS_HOME = recordsPath('all', 'most-runs');

const fig = (n: number | null, dp = 2): string => (n === null ? '—' : n.toFixed(dp));
export const whole = (n: number | null): string => (n === null ? '—' : n.toLocaleString('en-US'));

/** Every supporting figure of a row, by column head. */
export function recordCells(row: RecordRow): Record<string, string> {
  const b = row.batting;
  const w = row.bowling;
  const i = row.innings;
  if (i) {
    return {
      Opponent: i.opponent.name || '—',
      Format: RECORD_FORMATS.find((f) => f.format === i.format)?.single ?? '—',
      Balls: whole(i.balls),
      Overs: i.balls ? `${Math.floor(i.balls / 6)}${i.balls % 6 ? `.${i.balls % 6}` : ''}` : '—',
      SR: i.balls ? fig((i.runs / i.balls) * 100) : '—',
      Econ: i.balls ? fig(i.runs / (i.balls / 6)) : '—',
      '4s': whole(i.fours),
      '6s': whole(i.sixes),
      Date: formatInZone(`${i.date}T00:00:00Z`, 'date', SERVER_ZONE),
    };
  }
  if (w) {
    return {
      Mat: whole(w.matches),
      Wkts: whole(w.wickets),
      Avg: fig(w.average),
      Econ: fig(w.economy),
      SR: fig(w.strikeRate, 1),
      '5w': whole(w.fiveWickets),
      BBI: w.best ?? '—',
    };
  }
  if (!b) return {};
  return {
    Mat: whole(b.matches),
    Inns: whole(b.innings),
    Runs: whole(b.runs),
    HS: b.highScore === null ? '—' : `${whole(b.highScore)}${b.highScoreNotOut ? '*' : ''}`,
    Avg: fig(b.average),
    SR: fig(b.strikeRate),
    '100s': whole(b.hundreds),
    '50s': whole(b.fifties),
    '4s': whole(b.fours),
    '6s': whole(b.sixes),
  };
}
