import type { InningsScore, Match } from '@/types';
import { DEFAULT_BALLS_PER_OVER, ballsFrom } from './overs';

const STATUS_ORDER: Record<Match['status'], number> = { UPCOMING: 0, LIVE: 1, COMPLETED: 2 };

/**
 * How far a match has got: status first, then balls bowled, then innings started. Balls outrank
 * innings because the upstream can close an innings by mistake and then play on in it.
 */
function progress(m: Match): [number, number, number] {
  const batted = (m.scorecard?.innings ?? []).filter((i) => !i.notStarted);
  const balls = batted.reduce((n, i) => n + ballsFrom(i.overs, m.ballsPerOver || undefined), 0);
  return [STATUS_ORDER[m.status], balls, batted.length];
}

/** Whether `a` is less far on than `b`, the most significant figure first. */
export function behind(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/**
 * A poll's matches, minus any that went backwards. The upstream's list is served from
 * a cache, and a stale copy can land after a fresher one — the ticker read 91/2
 * and then 85/2 in the same over. Play only moves forward, so a snapshot behind
 * the one already shown is dropped for it until the feed catches up.
 */
export function keepNewest(prev: Match[], next: Match[]): Match[] {
  if (!prev.length) return next;
  const before = new Map(prev.map((m) => [m.id, m]));
  return next.map((m) => {
    const old = before.get(m.id);
    return old && behind(progress(m), progress(old)) ? old : m;
  });
}

/** Whether a card held from earlier is more than an over behind the match list: too old to open a page on. */
export function leftBehind(
  card: InningsScore[],
  list: InningsScore[] | undefined,
  ballsPerOver = DEFAULT_BALLS_PER_OVER
): boolean {
  const bowled = (innings: InningsScore[]) =>
    innings.reduce((n, i) => n + (i.notStarted ? 0 : ballsFrom(i.overs, ballsPerOver)), 0);
  return Boolean(list) && bowled(list ?? []) - bowled(card) > ballsPerOver;
}

// Wickets last: a copy a few seconds old can match on balls and runs and still miss the wicket.
function cardProgress(card: InningsScore[], ballsPerOver: number): number[] {
  const sum = (figure: (i: InningsScore) => number) => card.reduce((n, i) => n + (i.notStarted ? 0 : figure(i)), 0);
  return [
    sum((i) => ballsFrom(i.overs, ballsPerOver)),
    sum((i) => i.runs),
    sum((i) => i.wickets + (i.bowling ?? []).reduce((n, b) => n + b.wickets, 0)),
  ];
}

/** Whether a scorecard is an older copy of the one held; the Worker can answer with one minutes old. */
export function cardBehind(next: InningsScore[], held: InningsScore[], ballsPerOver = DEFAULT_BALLS_PER_OVER): boolean {
  return behind(cardProgress(next, ballsPerOver), cardProgress(held, ballsPerOver));
}
