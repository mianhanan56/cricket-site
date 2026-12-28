import type { PlayerFormEntry, PlayerProfile } from '@/types';
import { isRecent } from './liveFigures';
import { behind } from './liveScore';

/** Recent bowling, for those who bowl: a batter's handful of overs is not bowling form. */
export const shownBowling = (p: PlayerProfile): PlayerFormEntry[] =>
  p.bowling.some((r) => r.innings > 0 || r.wickets > 0) ? p.recentBowling : [];

/** Matches in the recent form that can still be in progress. */
export const recentMatchIds = (p: PlayerProfile): string[] =>
  [...p.recentBatting, ...p.recentBowling].filter((e) => e.matchId && isRecent(e.date)).map((e) => e.matchId as string);

/** Whether `next` is an older copy of the profile held: its form stops at an earlier innings. */
export function profileBehind(next: PlayerProfile, held: PlayerProfile): boolean {
  // Newest first, so the first entry's match and how many innings of it are listed say how far a list has got.
  const reach = (list: PlayerFormEntry[]) => [
    +new Date(list[0]?.date ?? 0),
    list.filter((e) => e.matchId === list[0]?.matchId).length,
  ];
  return (
    behind(reach(next.recentBatting), reach(held.recentBatting)) ||
    behind(reach(next.recentBowling), reach(held.recentBowling))
  );
}
