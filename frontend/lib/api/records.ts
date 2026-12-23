// International leaders, names resolved through /mapping: all-time from the Worker's /records/top,
// a calendar year from /records/year (built by the Worker from every scorecard).
import type { Team } from '@/types';
import { apiGet, type FetchOpts } from './client';
import { playerImageUrl, resolveKeys, toTeam, type NameCache } from './names';

export type RecordFormat = 'all' | 'test' | 'odi' | 't20i';
/** 'all-time' or a calendar year. */
export type RecordPeriod = 'all-time' | number;
export type RecordKind = 'RUNS' | 'WICKETS' | 'HUNDREDS' | 'FIFTIES' | 'SIXES' | 'FOURS';

const FORMAT_CODES: Record<RecordFormat, number> = { all: -1, test: 3, odi: 1, t20i: 2 };
const KIND_CODES: Record<RecordKind, number> = { RUNS: 0, WICKETS: 1, FIFTIES: 2, SIXES: 3, FOURS: 4, HUNDREDS: 6 };

export const RECORD_PAGE_SIZE = 10;
/** The Worker serves the top 100. */
export const RECORD_MAX_PAGE = 10;

interface ApiRecordBatting {
  player: string;
  team: string;
  matches: number;
  innings: number;
  runs: number;
  highScore: number;
  /** Year lists only. */
  highScoreNotOut?: boolean;
  average: number | null;
  strikeRate: number | null;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
}

interface ApiRecordBowling {
  player: string;
  team: string;
  matches: number;
  wickets: number;
  /** Year lists only: best innings figures, "6/45". */
  bestBowling?: string;
  average: number | null;
  strikeRate: number | null;
  economy: number | null;
  fiveWickets: number;
}

interface ApiRecords {
  batting?: ApiRecordBatting[];
  bowling?: ApiRecordBowling[];
}

export interface RecordBatting {
  matches: number;
  innings: number;
  runs: number;
  highScore: number | null;
  highScoreNotOut: boolean;
  average: number | null;
  strikeRate: number | null;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
}

export interface RecordBowling {
  matches: number;
  wickets: number;
  /** Best innings figures; year lists only. */
  best: string | null;
  average: number | null;
  strikeRate: number | null;
  economy: number | null;
  fiveWickets: number;
}

export interface RecordRow {
  rank: number;
  playerKey: string;
  playerName: string;
  playerImage: string;
  team: Team;
  /** The figure the list is ranked by. */
  value: number;
  batting: RecordBatting | null;
  bowling: RecordBowling | null;
}

export interface RecordPage {
  rows: RecordRow[];
  hasMore: boolean;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown): number => num(v) ?? 0;

const VALUE: Record<RecordKind, (b: RecordBatting | null, w: RecordBowling | null) => number> = {
  RUNS: (b) => b?.runs ?? 0,
  WICKETS: (_, w) => w?.wickets ?? 0,
  HUNDREDS: (b) => b?.hundreds ?? 0,
  FIFTIES: (b) => b?.fifties ?? 0,
  SIXES: (b) => b?.sixes ?? 0,
  FOURS: (b) => b?.fours ?? 0,
};

function toBatting(r: ApiRecordBatting): RecordBatting {
  return {
    matches: count(r.matches),
    innings: count(r.innings),
    runs: count(r.runs),
    highScore: num(r.highScore),
    highScoreNotOut: r.highScoreNotOut === true,
    average: num(r.average),
    strikeRate: num(r.strikeRate),
    hundreds: count(r.hundreds),
    fifties: count(r.fifties),
    fours: count(r.fours),
    sixes: count(r.sixes),
  };
}

function toBowling(r: ApiRecordBowling): RecordBowling {
  return {
    matches: count(r.matches),
    wickets: count(r.wickets),
    best: typeof r.bestBowling === 'string' ? r.bestBowling : null,
    average: num(r.average),
    strikeRate: num(r.strikeRate),
    economy: num(r.economy),
    fiveWickets: count(r.fiveWickets),
  };
}

const thisYear = () => new Date().getUTCFullYear();
const NAME_RETRY_MS = 600;

/** One page (10 players) of a list. Throws when the Worker can't answer. */
export async function getApiRecords(
  kind: RecordKind,
  format: RecordFormat,
  page = 1,
  opts: FetchOpts = {},
  period: RecordPeriod = 'all-time'
): Promise<RecordPage> {
  const qs = new URLSearchParams({ type: String(KIND_CODES[kind]), format: String(FORMAT_CODES[format]), page: String(page) });
  if (period !== 'all-time') qs.set('year', String(period));
  // A finished year only moves when a late card lands; the current one moves with every result.
  const revalidate = period === 'all-time' ? 3600 : period < thisYear() ? 86_400 : 600;
  const body = await apiGet<ApiRecords>(`/records/${period === 'all-time' ? 'top' : 'year'}?${qs}`, { revalidate, ...opts });

  const source: Array<ApiRecordBatting | ApiRecordBowling> = kind === 'WICKETS' ? body.bowling ?? [] : body.batting ?? [];
  // Ranked by position in the upstream's page, so a skipped row doesn't shift the rest.
  const lines = source
    .map((r, i) => ({ r, rank: (page - 1) * RECORD_PAGE_SIZE + i + 1 }))
    .filter(({ r }) => typeof r?.player === 'string' && r.player);

  // On the server a failed name read fails the render, so ISR keeps the last good page rather
  // than caching keys for an hour; in the browser ("Load more") the keys stand in. One retry
  // first: the read sometimes misses for a moment upstream, and that alone took the page down.
  const keys = { p: lines.map(({ r }) => r.player), t: lines.map(({ r }) => r.team).filter(Boolean) };
  const names: NameCache | null = await resolveKeys(keys, opts)
    .catch(async () => {
      await new Promise((r) => setTimeout(r, NAME_RETRY_MS));
      return resolveKeys(keys, opts);
    })
    .catch((err: unknown) => {
      if (typeof window === 'undefined') throw err;
      return null;
    });

  const rows = lines.map(({ r, rank }): RecordRow => {
    const batting = kind === 'WICKETS' ? null : toBatting(r as ApiRecordBatting);
    const bowling = kind === 'WICKETS' ? toBowling(r as ApiRecordBowling) : null;
    return {
      rank,
      playerKey: r.player,
      playerName: names?.p.get(r.player)?.name ?? r.player,
      playerImage: playerImageUrl(r.player),
      team: names ? toTeam(r.team ?? '', names) : { id: r.team ?? '', name: r.team ?? '', shortName: r.team ?? '', country: '', logo: null },
      value: VALUE[kind](batting, bowling),
      batting,
      bowling,
    };
  });

  return { rows, hasMore: source.length === RECORD_PAGE_SIZE && page < RECORD_MAX_PAGE };
}

/** The calendar years with a finished list, newest first, per format. */
export async function getRecordYears(opts: FetchOpts = {}): Promise<Record<RecordFormat, number[]>> {
  // Hourly: a page's lowest fetch revalidate becomes the page's, and a year only appears once.
  const body = await apiGet<{ years?: Record<string, unknown> }>('/records/years', { revalidate: 3600, ...opts });
  const years = (code: number) => {
    const list = body.years?.[String(code)];
    return Array.isArray(list) ? list.filter((y): y is number => Number.isInteger(y)).sort((a, b) => b - a) : [];
  };
  return { all: years(-1), test: years(3), odi: years(1), t20i: years(2) };
}
