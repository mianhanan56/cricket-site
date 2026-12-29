// The live match list. The Worker decodes it (worker/src/matches): status, scores, notes,
// results and names all arrive settled.
import type { Match } from '@/types';
import { apiGet, type FetchOpts } from './client';
import { getApiArchivedMatch } from './schedule';

/** Keyed by match id, not an array: the live socket's diffs are applied by id. */
export type ApiMatchList = Record<string, Match>;

/** Every match the upstream knows about — live, upcoming and recently finished. */
export function getApiMatches(opts: FetchOpts = {}): Promise<ApiMatchList> {
  return apiGet<ApiMatchList>('/matches/list', { revalidate: 15, ...opts });
}

/** A list body, a poll's or the live socket's, newest first. */
export const matchesOf = (list: ApiMatchList): Match[] =>
  Object.values(list).sort((a, b) => +new Date(b.startTime) - +new Date(a.startTime));

export async function getApiMatchList(opts: FetchOpts = {}): Promise<Match[]> {
  return matchesOf(await getApiMatches(opts));
}

/**
 * One match by key, or null. The live list is tried first (one shared cache entry);
 * a match that has aged out of that window is rebuilt by `getApiArchivedMatch`.
 */
export async function getApiMatch(id: string, opts: FetchOpts = {}): Promise<Match | null> {
  const list = await getApiMatches(opts);
  return Object.hasOwn(list, id) ? list[id] : getApiArchivedMatch(id, opts);
}
