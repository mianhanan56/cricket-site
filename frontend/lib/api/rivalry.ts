// Two men's international sides' meetings since the Worker's records begin (Tests from Dec 1949),
// from the Worker's records builder, with the leading run scorers and wicket takers between them.
import type { Team } from '@/types';
import { attributeResult } from './attribution';
import { apiGet, type FetchOpts } from './client';
import { playerImageUrl, resolveKeys, teamLogoUrl, toTeam, type NameCache } from './names';

export const RIVALRY_FORMATS = ['Test', 'ODI', 'T20I'] as const;
export type RivalryFormat = (typeof RIVALRY_FORMATS)[number];
/** Leaders are kept per format slug, and for all three together. */
export type RivalryScope = 'all' | 'test' | 'odi' | 't20i';

const FORMAT_OF: Record<number, RivalryFormat> = { 3: 'Test', 1: 'ODI', 2: 'T20I' };
const SCOPE_OF: Record<string, RivalryScope> = { '-1': 'all', 3: 'test', 1: 'odi', 2: 't20i' };

export interface RivalryMeeting {
  key: string;
  format: RivalryFormat;
  /** Start, ISO. */
  date: string;
  /** The result sentence; null while older results are still being filled in, or none was given. */
  result: string | null;
  /** Null when the sentence names neither side: a draw, a tie, no result, or wording we can't read. */
  winnerKey: string | null;
}

export interface RivalryPlayer {
  key: string;
  name: string;
  image: string;
  teamKey: string;
  matches: number;
}

export interface RivalryBatter extends RivalryPlayer {
  innings: number;
  runs: number;
  average: number | null;
  hundreds: number;
  highScore: number;
  highScoreNotOut: boolean;
}

export interface RivalryBowler extends RivalryPlayer {
  wickets: number;
  average: number | null;
  economy: number | null;
  /** "6/45". */
  best: string;
}

export interface Rivalry {
  teams: [Team, Team];
  /** Newest first. */
  meetings: RivalryMeeting[];
  leaders: Partial<Record<RivalryScope, { batting: RivalryBatter[]; bowling: RivalryBowler[] }>>;
  /** False while the Worker is still filling in older results: wins would read short. */
  resultsReady: boolean;
}

interface ApiLine {
  player?: string;
  team?: string;
  matches?: number;
  innings?: number;
  runs?: number;
  average?: number | null;
  hundreds?: number;
  highScore?: number;
  highScoreNotOut?: boolean;
  wickets?: number;
  economy?: number | null;
  bestBowling?: string;
}

interface ApiRivalry {
  meetings?: Array<{ key?: string; format?: number; t?: number; result?: string | null }>;
  leaders?: Record<string, { batting?: ApiLine[]; bowling?: ApiLine[] }>;
  results?: boolean;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const count = (v: unknown): number => num(v) ?? 0;
const lines = (list: ApiLine[] | undefined) => (list ?? []).filter((l) => typeof l.player === 'string' && l.player);

/** Throws when the Worker can't answer; a 404 (`isRejectedRequest`) is a Worker without the route. */
export async function getApiRivalry(a: string, b: string, opts: FetchOpts = {}): Promise<Rivalry> {
  const body = await apiGet<ApiRivalry>(`/records/rivalry?${new URLSearchParams({ a, b })}`, {
    revalidate: 3600,
    ...opts,
  });
  const leaders = Object.entries(body.leaders ?? {});
  const players = leaders.flatMap(([, l]) => [...lines(l.batting), ...lines(l.bowling)].map((x) => x.player!));
  // In the browser a failed name read leaves keys standing in, as on the records pages.
  const names: NameCache | null = await resolveKeys({ t: [a, b], p: players }, opts).catch(() => null);
  const teamOf = (key: string): Team =>
    names ? toTeam(key, names) : { id: key, name: key, shortName: key, country: '', logo: teamLogoUrl(key) };
  const teams: [Team, Team] = [teamOf(a), teamOf(b)];

  const player = (l: ApiLine): RivalryPlayer => ({
    key: l.player!,
    name: names?.p.get(l.player!)?.name ?? l.player!,
    image: playerImageUrl(l.player!),
    teamKey: l.team ?? '',
    matches: count(l.matches),
  });

  const meetings = (body.meetings ?? []).flatMap((m): RivalryMeeting[] => {
    const format = FORMAT_OF[count(m.format)];
    if (!m.key || !format || num(m.t) === null) return [];
    const result = typeof m.result === 'string' && m.result ? m.result : null;
    return [
      {
        key: m.key,
        format,
        date: new Date(m.t!).toISOString(),
        result,
        winnerKey: attributeResult(result, teams[0], teams[1]).winnerKey,
      },
    ];
  });

  const out: Rivalry['leaders'] = {};
  for (const [code, l] of leaders) {
    const scope = SCOPE_OF[code];
    if (!scope) continue;
    out[scope] = {
      batting: lines(l.batting).map((x) => ({
        ...player(x),
        innings: count(x.innings),
        runs: count(x.runs),
        average: num(x.average),
        hundreds: count(x.hundreds),
        highScore: count(x.highScore),
        highScoreNotOut: x.highScoreNotOut === true,
      })),
      bowling: lines(l.bowling).map((x) => ({
        ...player(x),
        wickets: count(x.wickets),
        average: num(x.average),
        economy: num(x.economy),
        best: typeof x.bestBowling === 'string' ? x.bestBowling : '',
      })),
    };
  }

  return { teams, meetings, leaders: out, resultsReady: body.results !== false };
}
