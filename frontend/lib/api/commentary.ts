// Whole innings of the ball-by-ball feed, for the commentary tab and the ball popups. A match's newest
// balls come decoded with its card (matchView.ts); a whole innings is too much for the Worker's CPU limit.
import type { CommentaryBall } from '@/types';
import { apiGet } from './client';
import { feedFromRows, type ApiFeedRow, type FeedItems } from './feedRows';

/** Every delivery of one innings in one request. */
export async function getApiInningsBalls(matchKey: string, inning: number): Promise<CommentaryBall[]> {
  return (await getApiInningsFeed(matchKey, inning)).balls;
}

/**
 * One innings decoded whole. A cursor that is not a feed id makes the upstream send the whole
 * feed oldest first; `inning` narrows it.
 */
export async function getApiInningsFeed(matchKey: string, inning: number): Promise<FeedItems> {
  const qs = new URLSearchParams({ matchKey, lastDocId: '1' });
  if (inning >= 0 && inning <= 3) qs.set('inning', String(inning));
  const rows = (await apiGet<ApiFeedRow[]>(`/match/commentary?${qs}`, { revalidate: 5 })) ?? [];
  return feedFromRows(rows);
}
