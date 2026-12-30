// Two men's international sides' meetings since the Worker's records begin (Tests from Dec 1949),
// from the Worker's records builder, with the leading run scorers and wicket takers between them.
import type { Team } from '@/types';
import { attributeResult } from './attribution';
import { apiGet, type FetchOpts } from './client';
import { cleanKey, playerImageUrl, resolveKeys, toTeam, type NameCache } from './names';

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

/** The two sides' names, which winners are read off. */
async function sideNames(a: string, b: string, players: string[], opts: FetchOpts): Promise<NameCache> {
  // Without them the record would show 0–0: an error, never a rejected request, which the page takes for a
  // Worker without the route.
  const names: NameCache = await resolveKeys({ t: [a, b], p: players }, opts).catch((err) => {
    throw new Error(`rivalry names: ${err instanceof Error ? err.message : String(err)}`);
  });
  // A read shared with another caller can settle without a side, which would read as 0–0 just the same.
  if (!names.t.has(cleanKey(a)) || !names.t.has(cleanKey(b))) throw new Error('rivalry names: a side is missing');
  return names;
}

/** Throws when the Worker can't answer; a 404 (`isRejectedRequest`) is a Worker without the route. */
export async function getApiRivalry(a: string, b: string, opts: FetchOpts = {}): Promise<Rivalry> {
  const body = await apiGet<ApiRivalry>(`/records/rivalry?${new URLSearchParams({ a, b })}`, {
    revalidate: 3600,
    ...opts,
  });
  const leaders = Object.entries(body.leaders ?? {});
  const players = leaders.flatMap(([, l]) => [...lines(l.batting), ...lines(l.bowling)].map((x) => x.player!));
  const names = await sideNames(a, b, players, opts);
  const teams: [Team, Team] = [toTeam(a, names), toTeam(b, names)];

  const player = (l: ApiLine): RivalryPlayer => ({
    key: l.player!,
    name: names.p.get(l.player!)?.name ?? l.player!,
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

export interface VersusMatch {
  key: string;
  format: RivalryFormat;
  /** Start, ISO. */
  date: string;
  result: string | null;
  winnerKey: string | null;
  innings: number;
  notOuts: number;
  runs: number;
  balls: number;
  bowlInnings: number;
  bowlBalls: number;
  bowlRuns: number;
  wickets: number;
}

export interface VersusBatting {
  matches: number;
  innings: number;
  runs: number;
  highScore: number;
  highScoreNotOut: boolean;
  average: number | null;
  strikeRate: number | null;
  hundreds: number;
  fifties: number;
}

export interface VersusBowling {
  matches: number;
  wickets: number;
  average: number | null;
  economy: number | null;
  strikeRate: number | null;
  best: string;
  fiveWickets: number;
}

/** One player against one side, from the meetings between that side and the player's own. */
export interface PlayerVersus {
  /** The player's side, then the other. */
  teams: [Team, Team];
  /** Their matches against the side, newest first. */
  meetings: VersusMatch[];
  totals: Partial<Record<RivalryScope, { batting: VersusBatting | null; bowling: VersusBowling | null }>>;
  resultsReady: boolean;
}

interface ApiVersus {
  meetings?: unknown;
  player?: {
    totals?: Record<string, { batting?: Record<string, unknown> | null; bowling?: Record<string, unknown> | null }>;
    matches?: Array<Record<string, unknown>>;
  };
  results?: boolean;
}

/** Null from a Worker that predates `p`: it drops the parameter and answers with the leaders. */
export async function getApiPlayerVersus(
  side: string,
  team: string,
  player: string,
  opts: FetchOpts = {}
): Promise<PlayerVersus | null> {
  const body = await apiGet<ApiVersus>(`/records/rivalry?${new URLSearchParams({ a: side, b: team, p: player })}`, {
    revalidate: 3600,
    ...opts,
  });
  if (!body.player) return null;
  const names = await sideNames(side, team, [], opts);
  const teams: [Team, Team] = [toTeam(side, names), toTeam(team, names)];

  const meetings = (body.player.matches ?? []).flatMap((m): VersusMatch[] => {
    const format = FORMAT_OF[count(m.format)];
    if (typeof m.key !== 'string' || !format || num(m.t) === null) return [];
    const result = typeof m.result === 'string' && m.result ? m.result : null;
    return [
      {
        key: m.key,
        format,
        date: new Date(m.t as number).toISOString(),
        result,
        winnerKey: attributeResult(result, teams[0], teams[1]).winnerKey,
        innings: count(m.innings),
        notOuts: count(m.notOuts),
        runs: count(m.runs),
        balls: count(m.balls),
        bowlInnings: count(m.bowlInnings),
        bowlBalls: count(m.bowlBalls),
        bowlRuns: count(m.bowlRuns),
        wickets: count(m.wickets),
      },
    ];
  });

  const totals: PlayerVersus['totals'] = {};
  for (const [code, t] of Object.entries(body.player.totals ?? {})) {
    const scope = SCOPE_OF[code];
    if (!scope) continue;
    const bat = t.batting;
    const bowl = t.bowling;
    totals[scope] = {
      batting: bat
        ? {
            matches: count(bat.matches),
            innings: count(bat.innings),
            runs: count(bat.runs),
            highScore: count(bat.highScore),
            highScoreNotOut: bat.highScoreNotOut === true,
            average: num(bat.average),
            strikeRate: num(bat.strikeRate),
            hundreds: count(bat.hundreds),
            fifties: count(bat.fifties),
          }
        : null,
      bowling: bowl
        ? {
            matches: count(bowl.matches),
            wickets: count(bowl.wickets),
            average: num(bowl.average),
            economy: num(bowl.economy),
            strikeRate: num(bowl.strikeRate),
            best: typeof bowl.bestBowling === 'string' ? bowl.bestBowling : '',
            fiveWickets: count(bowl.fiveWickets),
          }
        : null,
    };
  }

  return { teams, meetings, totals, resultsReady: body.results !== false };
}
