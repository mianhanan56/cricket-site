// Teams on /players/compare: the record between two sides from their meetings (lib/api/rivalry).
import type { Rivalry, RivalryFormat, RivalryMeeting, RivalryScope } from './api/rivalry';
import { RIVALRY_FORMATS } from './api/rivalry';
import { isNoResult } from './headToHead';
import { formatSlug } from './matchup';

/** Anything listed by format: two sides' meetings, or one player's matches against a side. */
type ByFormat<M = { format: RivalryFormat }> = { meetings: M[] };

/** The formats they have met in, Test first. */
export const rivalryFormats = (r: ByFormat): RivalryFormat[] =>
  RIVALRY_FORMATS.filter((f) => r.meetings.some((m) => m.format === f));

/** The format they have met in most; Test first on a tie. */
export function defaultRivalryFormat(r: ByFormat): RivalryFormat | null {
  const count = (f: RivalryFormat) => r.meetings.filter((m) => m.format === f).length;
  return rivalryFormats(r).reduce<RivalryFormat | null>(
    (best, f) => (!best || count(f) > count(best) ? f : best),
    null
  );
}

/** The format a `format` slug stands for: null for "all", the default for none or one they never met in. */
export function pickedRivalryFormat(r: ByFormat, slug: string): RivalryFormat | null {
  if (slug === 'all') return null;
  return rivalryFormats(r).find((f) => formatSlug(f) === slug) ?? defaultRivalryFormat(r);
}

export const scopeOf = (format: RivalryFormat | null): RivalryScope =>
  format ? (formatSlug(format) as RivalryScope) : 'all';

export const meetingsIn = <M extends { format: RivalryFormat }>(r: ByFormat<M>, format: RivalryFormat | null): M[] =>
  format ? r.meetings.filter((m) => m.format === format) : r.meetings;

export interface RivalryRecord {
  played: number;
  wins: [number, number];
  /** Drawn, tied or no result. */
  drawn: number;
  /** A result that names neither side and isn't a draw, tie or no result; or no result sentence at all. */
  unresolved: number;
}

export function recordOf(meetings: RivalryMeeting[], [a, b]: [string, string]): RivalryRecord {
  const rec: RivalryRecord = { played: meetings.length, wins: [0, 0], drawn: 0, unresolved: 0 };
  for (const m of meetings) {
    if (m.winnerKey === a) rec.wins[0]++;
    else if (m.winnerKey === b) rec.wins[1]++;
    else if (m.result && isNoResult(m.result)) rec.drawn++;
    else rec.unresolved++;
  }
  return rec;
}

const PLURAL: Record<RivalryFormat, string> = { Test: 'Tests', ODI: 'ODIs', T20I: 'T20Is' };

/** "Tests since 1950": the Worker's Test list starts in December 1949, so a Test record isn't all-time. */
export function recordTitle(format: RivalryFormat | null, meetings: Array<{ format: RivalryFormat }>): string {
  const title = format ? PLURAL[format] : 'All formats';
  return meetings.some((m) => m.format === 'Test') ? `${title} since 1950` : title;
}

/** The short mark beside a meeting: the winner's short name, or what kind of no-win it was. */
export function meetingMark(m: Pick<RivalryMeeting, 'winnerKey' | 'result'>, teams: Rivalry['teams']): string {
  if (m.winnerKey) return teams.find((t) => t.id === m.winnerKey)?.shortName ?? '—';
  const result = m.result ?? '';
  if (/draw/i.test(result)) return 'Draw';
  if (/\btie|tied/i.test(result)) return 'Tie';
  if (/no result|abandon/i.test(result)) return 'NR';
  return '—';
}
