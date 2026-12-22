import type { RecordFormat, RecordKind, RecordPeriod, RecordRow } from './api/records';

export interface RecordKindSpec {
  kind: RecordKind;
  slug: string;
  label: string;
  /** Column head for the ranked figure. */
  head: string;
  /** Unit under the leader's figure. */
  unit: string;
}

export const RECORD_KINDS: RecordKindSpec[] = [
  { kind: 'RUNS', slug: 'most-runs', label: 'Most runs', head: 'Runs', unit: 'runs' },
  { kind: 'WICKETS', slug: 'most-wickets', label: 'Most wickets', head: 'Wkts', unit: 'wickets' },
  { kind: 'HUNDREDS', slug: 'most-hundreds', label: 'Most hundreds', head: '100s', unit: 'hundreds' },
  { kind: 'FIFTIES', slug: 'most-fifties', label: 'Most fifties', head: '50s', unit: 'fifties' },
  { kind: 'SIXES', slug: 'most-sixes', label: 'Most sixes', head: '6s', unit: 'sixes' },
  { kind: 'FOURS', slug: 'most-fours', label: 'Most fours', head: '4s', unit: 'fours' },
];

export interface RecordFormatSpec {
  format: RecordFormat;
  slug: string;
  /** Switch label. */
  tab: string;
  /** "Most runs in …". */
  phrase: string;
}

export const RECORD_FORMATS: RecordFormatSpec[] = [
  { format: 'all', slug: 'all', tab: 'All', phrase: 'international cricket' },
  { format: 'test', slug: 'test', tab: 'Tests', phrase: 'Tests' },
  { format: 'odi', slug: 'odi', tab: 'ODIs', phrase: 'ODIs' },
  { format: 't20i', slug: 't20i', tab: 'T20Is', phrase: 'T20Is' },
];

/** `all-time` or a four-digit year; whether that year is built is the Worker's to say. */
export function parsePeriod(slug: string): RecordPeriod | null {
  if (slug === 'all-time') return slug;
  return /^(18|19|20)\d\d$/.test(slug) ? Number(slug) : null;
}

export const periodLabel = (period: RecordPeriod) => (period === 'all-time' ? 'All-time' : String(period));

export const recordKindBySlug = (slug: string) => RECORD_KINDS.find((k) => k.slug === slug) ?? null;
export const recordFormatBySlug = (slug: string) => RECORD_FORMATS.find((f) => f.slug === slug) ?? null;

export const recordsPath = (format: string, kind: string, period: RecordPeriod | string = 'all-time') => `/records/${format}/${kind}/${period}`;

export const RECORDS_HOME = recordsPath('all', 'most-runs');

const fig = (n: number | null, dp = 2): string => (n === null ? '—' : n.toFixed(dp));
export const whole = (n: number | null): string => (n === null ? '—' : n.toLocaleString('en-US'));

/** Every supporting figure of a row, by column head. */
export function recordCells(row: RecordRow): Record<string, string> {
  const b = row.batting;
  const w = row.bowling;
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
