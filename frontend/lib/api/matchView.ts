// One match as the Worker built it (worker/src/match): the card, the newest balls and the figures.
import type { LiveEvent, MatchFormat } from '@/types';
import type { MatchStory, MatchView } from '../matchView';
import { apiGet, type FetchOpts } from './client';

// The Worker asks for the format only once a match has left the list, which would have said it.
const query = (matchKey: string, format: MatchFormat) => new URLSearchParams({ key: matchKey, format });

/** `final` keeps a finished match's long-held read apart from one made in play, as in `getApiScorecard`. */
export function getApiMatchView(
  matchKey: string,
  opts: FetchOpts & { format: MatchFormat; final?: boolean }
): Promise<MatchView> {
  const { format, final, ...fetchOpts } = opts;
  const qs = query(matchKey, format);
  if (final) qs.set('final', '1');
  return apiGet<MatchView>(`/match/view?${qs}`, { revalidate: 5, ...fetchOpts });
}

/** The match so far from its innings read whole. */
export function getApiMatchStory(matchKey: string, opts: FetchOpts & { format: MatchFormat }): Promise<MatchStory> {
  const { format, ...fetchOpts } = opts;
  return apiGet<MatchStory>(`/match/story?${query(matchKey, format)}`, { revalidate: 5, ...fetchOpts });
}

/** What just happened, for a tab the live channel can't reach: in every match, or one match's balls. `ts` is the Worker's clock. */
export function getApiEvents(matchKey: string | null, opts: FetchOpts = {}): Promise<{ ts: number; events: LiveEvent[] }> {
  return apiGet(`/match/events${matchKey ? `?${new URLSearchParams({ key: matchKey })}` : ''}`, { revalidate: 5, ...opts });
}
