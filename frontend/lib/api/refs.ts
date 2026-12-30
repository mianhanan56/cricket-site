// Teams, series and grounds from their keys, given the names. Pure: the Worker's match list
// (worker/src/matches) builds its matches with these too.
import type { Team } from '@/types';

export interface NamedEntry {
  name: string;
  /** Teams and series only. */
  shortName?: string;
}

/** Names by key, one map per kind: teams, venues, series, players. */
export type Names = Record<'t' | 'v' | 's' | 'p', ReadonlyMap<string, NamedEntry>>;

/** The upstream prefixes some keys with "^" on the match object but not in the map. */
export const cleanKey = (key: string | undefined): string => (typeof key === 'string' ? key.replace(/^\^/, '') : '');

/** The upstream serves team badges off Akamai, keyed by the same f_key as the match. */
const TEAM_LOGO_BASE = 'https://cricketvectors.akamaized.net/Teams';

/** Crest URL for a team f_key, or null when there is no key to build one from. */
export function teamLogoUrl(key: string | undefined): string | null {
  const clean = cleanKey(key);
  return clean ? `${TEAM_LOGO_BASE}/${clean}.png` : null;
}

/** A team from its key. An unresolved key degrades to the key itself rather than throwing. */
export function toTeam(key: string | undefined, names: Pick<Names, 't'>): Team {
  const clean = cleanKey(key);
  const entry = names.t.get(clean);
  const name = entry?.name ?? clean;

  return {
    id: clean,
    name,
    shortName: entry?.shortName ?? clean,
    country: name,
    logo: teamLogoUrl(clean),
  };
}

/** A series as `{ id, name }`; "Cricket" when the mapping has no name for it. */
export function seriesRef(key: string, names: Pick<Names, 's'>): { id: string; name: string } {
  return { id: key, name: names.s.get(key)?.name ?? 'Cricket' };
}

/** The ground's name ("TBD" when unknown) and its key (null when there is none). */
export function venueOf(key: string | undefined, names: Pick<Names, 'v'>): { venue: string; venueId: string | null } {
  const id = cleanKey(key);
  return { venue: names.v.get(id)?.name ?? 'TBD', venueId: id || null };
}

/** A player's name as the upstream prints it on a card: the third name token, or the last if shorter. */
export function shortName(key: string | undefined, names: Pick<Names, 'p'>): string {
  if (!key) return '';
  const full = names.p.get(key)?.name;
  if (!full) return key;

  const parts = full.trim().split(/\s+/);
  return parts[Math.min(parts.length - 1, 2)];
}
