// Scorecards, decoded by the Worker (worker/src/match/card.ts).
import type { InningsScore, MatchStatus } from '@/types';
import { apiGet, type FetchOpts } from './client';

// `final` is dropped by the Worker: Next keys its fetch cache by URL alone, so a finished card's hour-long
// read would otherwise take the copy a live read wrote before the last ball.
export function getApiScorecard(
  matchKey: string,
  opts: FetchOpts & { ballsPerOver?: number; status?: MatchStatus; final?: boolean } = {}
): Promise<InningsScore[]> {
  const { ballsPerOver, status, final, ...fetchOpts } = opts;
  const qs = new URLSearchParams({ key: matchKey });
  if (ballsPerOver) qs.set('perOver', String(ballsPerOver));
  if (status === 'LIVE') qs.set('live', '1');
  if (final) qs.set('final', '1');
  return apiGet<InningsScore[]>(`/match/card?${qs}`, { revalidate: 5, ...fetchOpts });
}
