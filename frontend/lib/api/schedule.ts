// Matches outside the live feed's window, rebuilt from series schedule rows:
// aged-out results, and fixtures the upstream has not given a match key yet.
import type { Match } from '@/types';
import { apiGet, isRejectedRequest, type FetchOpts } from './client';
import { DEFAULT_BALLS_PER_OVER } from '../overs';
import { knockoutStage, scheduleBalls, scheduleFormat, scheduleStatus } from './codes';
import type { ApiMatchInfo } from './matchInfo';
import { cleanKey, isKey, resolveKeys, seriesRef, toTeam, venueOf } from './names';
import { getApiScorecard } from './scorecard';

/** One match as /series/matches sends it, grouped under a date key ("2026/7/21"). */
export interface ApiSeriesMatch {
  /** Empty until the upstream allocates one, a day or two before the match. */
  matchKey: string;
  /** The upstream's row id, on every row; addresses an unallocated fixture (see `scheduledMatchId`). */
  id?: number;
  team1Key?: string;
  team2Key?: string;
  venueKey?: string;
  /** Match number within the series: "1", "Final", or a knockout code ("^0"). */
  matchNumber?: string;
  startTime?: number;
  /** 0 upcoming, 1 live, 2 finished. */
  status?: number;
  /** Once there is one. */
  result?: string;
  /** 1 ODI, 2 T20, 3 Test, 4 T10, 5 The Hundred. */
  format?: number;
}

export type ApiSeriesMatchesResponse = Record<string, ApiSeriesMatch[]>;

/** A refused request means no such thing; anything else is an outage and must not read as a 404. */
export function nullIfRejected(err: unknown): null {
  if (isRejectedRequest(err)) return null;
  throw err;
}

/** Raw schedule for one series, grouped by date. */
export function getApiSeriesMatches(
  seriesKey: string,
  opts: FetchOpts = {}
): Promise<ApiSeriesMatchesResponse> {
  return apiGet<ApiSeriesMatchesResponse>(
    `/series/matches?key=${encodeURIComponent(cleanKey(seriesKey))}`,
    { revalidate: 300, ...opts }
  );
}

/** Every row of a schedule, ungrouped. */
export const scheduleRows = (raw: ApiSeriesMatchesResponse | null | undefined): ApiSeriesMatch[] =>
  Object.values(raw ?? {}).flat();

/**
 * A match the live feed has aged out of, so its links don't 404. `/match/info`
 * answers for any age and names the series; that series' schedule row gives the
 * sides, venue, status and result; the card gives the innings. No `note` or
 * `playerOfMatch`: the upstream sends those only on the feed object.
 */
export async function getApiArchivedMatch(id: string, opts: FetchOpts = {}): Promise<Match | null> {
  const key = cleanKey(id);
  if (!isKey(key)) return null;

  // Nothing on this path is live, so each endpoint keeps its own window rather than the caller's.
  const archived: FetchOpts = { signal: opts.signal };

  // Read alongside the info rather than after the schedule, which would say how many balls an over has:
  // the few with five are read again.
  const readCard = (ballsPerOver: number) =>
    getApiScorecard(key, { ...archived, revalidate: 3600, final: true, ballsPerOver }).catch(() => []);
  const [info, card] = await Promise.all([
    apiGet<ApiMatchInfo>(`/match/info?key=${encodeURIComponent(key)}`, { ...archived, revalidate: 3600 }).catch(
      nullIfRejected
    ),
    readCard(DEFAULT_BALLS_PER_OVER),
  ]);

  const seriesKey = cleanKey(info?.seriesKey);
  if (!seriesKey) return null;

  const schedule = await getApiSeriesMatches(seriesKey, archived).catch(nullIfRejected);
  const row = scheduleRows(schedule).find((m) => m && cleanKey(m.matchKey) === key);
  if (!row) return null;

  const status = scheduleStatus(row.status);
  const balls = scheduleBalls(row.format);

  const [names, innings] = await Promise.all([
    resolveKeys(
      {
        t: [row.team1Key ?? '', row.team2Key ?? ''],
        v: [row.venueKey ?? '', info?.venueKey ?? ''],
        s: [seriesKey],
      },
      archived
    ),
    // The upstream opens no innings slot before the first ball.
    status === 'UPCOMING' ? [] : balls.ballsPerOver === DEFAULT_BALLS_PER_OVER ? card : readCard(balls.ballsPerOver),
  ]);

  const startedAt = row.startTime ?? (info?.scheduledStart ? Date.parse(info.scheduledStart) : NaN);

  return {
    id: key,
    homeTeam: toTeam(row.team1Key ?? '', names),
    awayTeam: toTeam(row.team2Key ?? '', names),
    series: seriesRef(seriesKey, names),
    format: scheduleFormat(row.format),
    status,
    ...venueOf(row.venueKey || info?.venueKey, names),
    startTime: new Date(Number.isFinite(startedAt) ? startedAt : Date.now()).toISOString(),
    ...balls,
    result: row.result || null,
    note: null,
    matchNumber: Number(row.matchNumber) > 0 ? Number(row.matchNumber) : null,
    stage: knockoutStage(row.matchNumber),
    day: null,
    playerOfMatch: null,
    scorecard: innings.length ? { innings } : null,
  };
}

// A fixture without a match key is addressed by its series and schedule row id:
// `/matches/fx-2BG-47478`. Real keys never contain a dash, and once the upstream allocates
// a key the route redirects to it.
const SCHEDULED_ID_PREFIX = 'fx-';

/** The preview id for one row of a series schedule. */
export function scheduledMatchId(
  seriesKey: string | undefined,
  rowId: string | number | null | undefined
): string {
  return `${SCHEDULED_ID_PREFIX}${cleanKey(seriesKey)}-${rowId ?? ''}`;
}

/** The series and row an `fx-` id names, or null if this is not one. */
export function parseScheduledMatchId(
  id: string
): { seriesKey: string; rowId: string } | null {
  if (!id.startsWith(SCHEDULED_ID_PREFIX)) return null;
  const [seriesKey, rowId] = id.slice(SCHEDULED_ID_PREFIX.length).split('-');
  if (!seriesKey || !rowId || !isKey(cleanKey(seriesKey)) || !isKey(rowId)) return null;
  return { seriesKey: cleanKey(seriesKey), rowId };
}

/**
 * An unallocated fixture's header, from its schedule row — there is no card, feed
 * or squad without a key. `id` comes back as the real key once the upstream has allocated
 * one, which the route redirects to.
 */
export async function getApiScheduledMatch(
  id: string,
  opts: FetchOpts = {}
): Promise<Match | null> {
  const parsed = parseScheduledMatchId(id);
  if (!parsed) return null;
  const { seriesKey, rowId } = parsed;

  // A fixture weeks out doesn't move at the caller's live pace; only the signal passes through.
  const scheduled: FetchOpts = { signal: opts.signal };

  const schedule = await getApiSeriesMatches(seriesKey, scheduled).catch(nullIfRejected);
  const row = scheduleRows(schedule).find((m) => m && String(m.id ?? '') === rowId);
  if (!row?.startTime) return null;

  const names = await resolveKeys(
    { t: [row.team1Key ?? '', row.team2Key ?? ''], v: [row.venueKey ?? ''], s: [seriesKey] },
    scheduled
  );

  return {
    id: cleanKey(row.matchKey) || id,
    homeTeam: toTeam(row.team1Key ?? '', names),
    awayTeam: toTeam(row.team2Key ?? '', names),
    series: seriesRef(seriesKey, names),
    format: scheduleFormat(row.format),
    status: scheduleStatus(row.status),
    ...venueOf(row.venueKey, names),
    startTime: new Date(row.startTime).toISOString(),
    ...scheduleBalls(row.format),
    result: row.result || null,
    note: null,
    matchNumber: Number(row.matchNumber) > 0 ? Number(row.matchNumber) : null,
    stage: knockoutStage(row.matchNumber),
    day: null,
    playerOfMatch: null,
    scorecard: null,
  };
}
