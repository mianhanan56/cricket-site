// International leaders, names resolved through /mapping: all-time from the Worker's /records/top,
// a calendar year from /records/year (built by the Worker from every scorecard).
import type { Team } from '@/types';
import { apiGet, type FetchOpts } from './client';
import { playerImageUrl, resolveKeys, toTeam, type NameCache } from './names';

/** `t20` is every T20 with official status: T20Is, the leagues, domestic cups, A sides and The Hundred. */
export type RecordFormat = 'all' | 'test' | 'odi' | 't20i' | 't20';
/** 'all-time' or a calendar year. */
export type RecordPeriod = 'all-time' | number;
export type RecordKind = 'RUNS' | 'WICKETS' | 'HUNDREDS' | 'FIFTIES' | 'SIXES' | 'FOURS' | 'HIGH_SCORES' | 'BEST_BOWLING';

const FORMAT_CODES: Record<RecordFormat, number> = { all: -1, test: 3, odi: 1, t20i: 2, t20: 20 };
/** The Worker's code for a league match inside a T20 list's single innings. */
const LEAGUE_MATCH = 6;
const KIND_CODES: Record<RecordKind, number> = { RUNS: 0, WICKETS: 1, FIFTIES: 2, SIXES: 3, FOURS: 4, HUNDREDS: 6, HIGH_SCORES: 7, BEST_BOWLING: 8 };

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

/** One innings of the year lists that rank single innings; the runs are the batter's or the bowler's. */
interface ApiRecordInnings {
  player: string;
  team: string;
  opponent: string;
  match: string;
  /** 1 or 2: a player's two innings of a match can be alike. */
  nth: number;
  format: number;
  date: string;
  runs: number;
  notOut?: boolean;
  wickets?: number;
  balls: number | null;
  fours?: number | null;
  sixes?: number | null;
}

interface ApiRecords {
  batting?: ApiRecordBatting[];
  bowling?: ApiRecordBowling[];
  innings?: ApiRecordInnings[];
  figures?: ApiRecordInnings[];
}

type ApiRecordRow = Partial<ApiRecordBatting & ApiRecordBowling & ApiRecordInnings> & { player: string };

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

/** The match a single-innings record was made in. */
export interface RecordInnings {
  matchKey: string;
  opponent: Team;
  format: RecordFormat;
  /** Calendar date, "2019-11-29". */
  date: string;
  runs: number;
  notOut: boolean;
  /** Null when the player had two innings in the match. */
  balls: number | null;
  fours: number | null;
  sixes: number | null;
}

export interface RecordRow {
  /** Unique within a list; a player can hold several innings. */
  id: string;
  rank: number;
  playerKey: string;
  playerName: string;
  playerImage: string;
  team: Team;
  /** The figure the list is ranked by. */
  value: number;
  /** `value` as printed: "34,357", "335*", "8/60". */
  figure: string;
  batting: RecordBatting | null;
  bowling: RecordBowling | null;
  innings: RecordInnings | null;
}

export interface RecordPage {
  rows: RecordRow[];
  hasMore: boolean;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown): number => num(v) ?? 0;

const VALUE: Record<RecordKind, (r: ApiRecordRow) => unknown> = {
  RUNS: (r) => r.runs,
  WICKETS: (r) => r.wickets,
  HUNDREDS: (r) => r.hundreds,
  FIFTIES: (r) => r.fifties,
  SIXES: (r) => r.sixes,
  FOURS: (r) => r.fours,
  HIGH_SCORES: (r) => r.runs,
  BEST_BOWLING: (r) => r.wickets,
};

const LISTS: Record<RecordKind, keyof ApiRecords> = {
  RUNS: 'batting',
  WICKETS: 'bowling',
  HUNDREDS: 'batting',
  FIFTIES: 'batting',
  SIXES: 'batting',
  FOURS: 'batting',
  HIGH_SCORES: 'innings',
  BEST_BOWLING: 'figures',
};

const formatOf = (code: number): RecordFormat =>
  code === LEAGUE_MATCH
    ? 't20'
    : ((Object.keys(FORMAT_CODES) as RecordFormat[]).find((f) => FORMAT_CODES[f] === code) ?? 'all');

function toInnings(r: ApiRecordInnings, names: NameCache | null): RecordInnings {
  return {
    matchKey: r.match,
    opponent: teamOf(r.opponent, names),
    format: formatOf(r.format),
    date: r.date,
    runs: count(r.runs),
    notOut: r.notOut === true,
    balls: num(r.balls),
    fours: num(r.fours),
    sixes: num(r.sixes),
  };
}

const teamOf = (key: string | undefined, names: NameCache | null): Team =>
  names ? toTeam(key ?? '', names) : { id: key ?? '', name: key ?? '', shortName: key ?? '', country: '', logo: null };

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
  period: RecordPeriod = 'all-time',
  /** One team's leaders, by team key; all-time only. */
  teamKey?: string
): Promise<RecordPage> {
  const qs = new URLSearchParams({ type: String(KIND_CODES[kind]), format: String(FORMAT_CODES[format]), page: String(page) });
  if (period !== 'all-time') qs.set('year', String(period));
  else if (teamKey) qs.set('team', teamKey);
  // All-time T20 is ranked by the Worker: the upstream has no list across competitions.
  const t20 = period === 'all-time' && format === 't20';
  if (t20) qs.delete('format');
  const route = period !== 'all-time' ? 'year' : t20 ? 't20' : teamKey ? 'team' : 'top';
  // A finished year only moves when a late card lands; the current one moves with every result.
  const revalidate = period === 'all-time' ? 3600 : period < thisYear() ? 86_400 : 600;
  const body = await apiGet<ApiRecords>(`/records/${route}?${qs}`, { revalidate, ...opts });

  const list = LISTS[kind];
  const source = (body[list] ?? []) as ApiRecordRow[];
  // Ranked by position in the upstream's page, so a skipped row doesn't shift the rest.
  const lines = source
    .map((r, i) => ({ r, rank: (page - 1) * RECORD_PAGE_SIZE + i + 1 }))
    .filter(({ r }) => typeof r?.player === 'string' && r.player);

  // On the server a failed name read fails the render, so ISR keeps the last good page rather
  // than caching keys for an hour; in the browser ("Load more") the keys stand in. One retry
  // first: the read sometimes misses for a moment upstream, and that alone took the page down.
  const keys = { p: lines.map(({ r }) => r.player), t: lines.flatMap(({ r }) => [r.team, r.opponent]).filter((k): k is string => Boolean(k)) };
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
    const innings = list === 'innings' || list === 'figures' ? toInnings(r as ApiRecordInnings, names) : null;
    const value = count(VALUE[kind](r));
    const figure = list === 'innings' ? `${value}${innings?.notOut ? '*' : ''}` : list === 'figures' ? `${value}/${count(r.runs)}` : value.toLocaleString('en-US');
    return {
      id: innings ? `${r.player}:${innings.matchKey}:${r.nth}` : r.player,
      rank,
      playerKey: r.player,
      playerName: names?.p.get(r.player)?.name ?? r.player,
      playerImage: playerImageUrl(r.player),
      team: teamOf(r.team, names),
      value,
      figure,
      batting: list === 'batting' ? toBatting(r as ApiRecordBatting) : null,
      bowling: list === 'bowling' ? toBowling(r as ApiRecordBowling) : null,
      innings,
    };
  });

  return { rows, hasMore: source.length === RECORD_PAGE_SIZE && page < RECORD_MAX_PAGE };
}

/** Per format the calendar years with a finished list, newest first; `allTime` the formats with an all-time list. */
export type RecordYears = Record<RecordFormat, number[]> & { allTime: RecordFormat[] };

export async function getRecordYears(opts: FetchOpts = {}): Promise<RecordYears> {
  // Hourly: a page's lowest fetch revalidate becomes the page's, and a year only appears once.
  const body = await apiGet<{ years?: Record<string, unknown>; allTime?: unknown }>('/records/years', {
    revalidate: 3600,
    ...opts,
  });
  const years = (code: number) => {
    const list = body.years?.[String(code)];
    return Array.isArray(list) ? list.filter((y): y is number => Number.isInteger(y)).sort((a, b) => b - a) : [];
  };
  // The internationals' all-time lists come from the upstream; T20's only once the Worker has built it.
  const t20AllTime = Array.isArray(body.allTime) && body.allTime.includes(FORMAT_CODES.t20);
  return {
    all: years(-1),
    test: years(3),
    odi: years(1),
    t20i: years(2),
    t20: years(20),
    allTime: ['all', 'test', 'odi', 't20i', ...(t20AllTime ? (['t20'] as const) : [])],
  };
}
