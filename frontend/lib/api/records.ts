// All-time international leaders from the Worker's /records/top, names resolved through /mapping.
import type { Team } from '@/types';
import { apiGet, type FetchOpts } from './client';
import { playerImageUrl, resolveKeys, toTeam, type NameCache } from './names';

export type RecordFormat = 'all' | 'test' | 'odi' | 't20i';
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
    average: num(r.average),
    strikeRate: num(r.strikeRate),
    economy: num(r.economy),
    fiveWickets: count(r.fiveWickets),
  };
}

/** One page (10 players) of an all-time list. Throws when the Worker can't answer. */
export async function getApiRecords(
  kind: RecordKind,
  format: RecordFormat,
  page = 1,
  opts: FetchOpts = {}
): Promise<RecordPage> {
  const qs = new URLSearchParams({ type: String(KIND_CODES[kind]), format: String(FORMAT_CODES[format]), page: String(page) });
  const body = await apiGet<ApiRecords>(`/records/top?${qs}`, { revalidate: 3600, ...opts });

  const source: Array<ApiRecordBatting | ApiRecordBowling> = kind === 'WICKETS' ? body.bowling ?? [] : body.batting ?? [];
  // Ranked by position in the upstream's page, so a skipped row doesn't shift the rest.
  const lines = source
    .map((r, i) => ({ r, rank: (page - 1) * RECORD_PAGE_SIZE + i + 1 }))
    .filter(({ r }) => typeof r?.player === 'string' && r.player);

  // On the server a failed name read fails the render, so ISR keeps the last good page rather
  // than caching keys for an hour; in the browser ("Load more") the keys stand in.
  const names: NameCache | null = await resolveKeys(
    { p: lines.map(({ r }) => r.player), t: lines.map(({ r }) => r.team).filter(Boolean) },
    opts
  ).catch((err: unknown) => {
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
