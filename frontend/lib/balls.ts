import type { BallExtra, CommentaryBall, InningsScore } from '@/types';
import { HUNDRED_BALLS_PER_OVER, ballsFrom } from './overs';
import { plural } from './text';

/**
 * A delivery as the UI renders it — the feed's ball minus fields nothing reads.
 * `timestamp` dates the last ball, which is how a stale stoppage is spotted.
 */
export type BallEntry = Pick<
  CommentaryBall,
  | 'id'
  | 'over'
  | 'ball'
  | 'runs'
  | 'batRuns'
  | 'extraRuns'
  | 'extra'
  | 'isWicket'
  | 'text'
  | 'scoreAfter'
  | 'inning'
  | 'timestamp'
>;

export const toBallEntry = ({
  id,
  over,
  ball,
  runs,
  batRuns,
  extraRuns,
  extra,
  isWicket,
  text,
  scoreAfter,
  inning,
  timestamp,
}: CommentaryBall): BallEntry => ({
  id,
  over,
  ball,
  runs,
  batRuns,
  extraRuns,
  extra,
  isWicket,
  text,
  scoreAfter,
  inning,
  timestamp,
});

type Delivery = Pick<CommentaryBall, 'id' | 'over' | 'ball' | 'extra' | 'scoreAfter' | 'inning'>;

/**
 * One entry per delivery. The upstream can re-publish a ball under a new id, which an id merge keeps
 * twice. A legal ball is its innings, over and ball; a wide or no ball shares its number with
 * the next delivery, so the score after it tells two of them apart. The newer id wins.
 */
export function dedupeDeliveries<T extends Delivery>(balls: T[]): T[] {
  const idOf = (b: T) => (Number.isFinite(Number(b.id)) ? Number(b.id) : Number.MIN_SAFE_INTEGER);
  const keyOf = (b: T) =>
    [b.inning ?? '', b.over, b.ball, isIllegal(b) ? `${b.extra}@${b.scoreAfter ?? b.id}` : 'legal'].join('|');
  const kept = new Map<string, T>();
  for (const b of balls) {
    const key = keyOf(b);
    const held = kept.get(key);
    if (!held || idOf(b) > idOf(held)) kept.set(key, b);
  }
  const keep = new Set(kept.values());
  return balls.filter((b) => keep.has(b));
}

/**
 * A lookup for the last index whose key is <= x, in log time and whatever order the keys are in:
 * suffix minima never decrease, and the last i with suffixMin[i] <= x is that index. A NaN key never
 * matches a finite x.
 */
export function lastIndexAtOrBelow(keys: readonly number[]): (x: number) => number {
  const suffixMin = new Array<number>(keys.length);
  let min = Infinity;
  for (let i = keys.length - 1; i >= 0; i--) {
    if (keys[i] < min) min = keys[i];
    suffixMin[i] = min;
  }
  return (x) => {
    let lo = 0;
    let hi = keys.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (suffixMin[mid] <= x) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
}

export const EXTRA_LABELS: Record<BallExtra, { short: string; long: string }> = {
  wide: { short: 'wd', long: 'Wide' },
  noball: { short: 'nb', long: 'No Ball' },
  bye: { short: 'b', long: 'Bye' },
  legbye: { short: 'lb', long: 'Leg Bye' },
};

/** Wides and no balls cost a run before anything is run off them. */
export function isIllegal(b: Pick<BallEntry, 'extra'>): boolean {
  return b.extra === 'wide' || b.extra === 'noball';
}

function scoredOffExtra(b: Pick<BallEntry, 'runs'>): number {
  return Math.max(b.runs - 1, 0);
}

export type BallKind = 'wicket' | 'six' | 'four' | 'wide' | 'noball' | 'extra' | 'run' | 'dot';

// Boundaries are read off the bat, not the total: four wides is not a four.
export function ballKind(b: BallEntry): BallKind {
  if (b.isWicket) return 'wicket';
  if (b.batRuns === 6) return 'six';
  if (b.batRuns === 4) return 'four';
  if (b.extra === 'wide') return 'wide';
  if (b.extra === 'noball') return 'noball';
  if (b.extra) return 'extra';
  return b.runs ? 'run' : 'dot';
}

/** "W", "4", "wd", "wd+4", "1lb" — a delivery in a token's worth of characters. */
export function shortLabel(b: BallEntry): string {
  if (b.isWicket) return b.runs ? `W+${b.runs}` : 'W';
  if (isIllegal(b)) {
    const scored = scoredOffExtra(b);
    const token = EXTRA_LABELS[b.extra as BallExtra].short;
    return scored ? `${token}+${scored}` : token;
  }
  if (b.extra) return `${b.runs}${EXTRA_LABELS[b.extra].short}`;
  return String(b.runs);
}

/** "Wide + 1 run", "No Ball + 4 runs", "4 runs". */
export function runsLabel(b: Pick<BallEntry, 'runs' | 'extra' | 'isWicket'>): string {
  const parts: string[] = [];
  if (isIllegal(b)) {
    const scored = scoredOffExtra(b);
    parts.push(EXTRA_LABELS[b.extra as BallExtra].long);
    if (scored) parts.push(plural(scored, 'run'));
  } else if (b.extra) {
    const word = EXTRA_LABELS[b.extra].long.toLowerCase();
    parts.push(`${b.runs} ${word}${b.runs === 1 ? '' : 's'}`);
  } else if (b.runs || !b.isWicket) {
    parts.push(plural(b.runs, 'run'));
  }
  if (b.isWicket) parts.unshift('W');
  return parts.join(' + ');
}

export function ballTitle(b: BallEntry): string {
  return `${b.over}.${b.ball} — ${runsLabel(b)}`;
}

/**
 * Deliveries the scorecard has caught up with. The card and the ball feed are
 * separate Worker cache entries and the card can trail by a few seconds, so
 * without this the last ball reads 46.0 over a score still at 45.5.
 */
export function reachedByCard<T extends Pick<BallEntry, 'over' | 'ball' | 'extra' | 'inning'>>(
  balls: T[],
  innings: InningsScore[],
  perOver: number
): T[] {
  const batted = innings.filter((i) => !i.notStarted);
  if (!batted.length) return balls;
  const current = batted.length - 1;
  const limit = ballsFrom(batted[current].overs, perOver);
  return balls.filter((b) => {
    const inn = b.inning ?? current;
    if (inn !== current) return inn < current;
    // A wide or no ball carries the number of the delivery still to come.
    return b.over * perOver + (isIllegal(b) ? b.ball - 1 : b.ball) <= limit;
  });
}

type Position = Pick<BallEntry, 'id' | 'over' | 'ball' | 'inning'>;

/** Latest first by place in the match: the upstream re-posts old balls under new ids. The id splits a wide from the ball bowled again. */
export function latestFirst(a: Position, b: Position): number {
  return (b.inning ?? 0) - (a.inning ?? 0) || b.over - a.over || b.ball - a.ball || Number(b.id) - Number(a.id) || 0;
}

/** Past this many balls behind the score, the feed's newest ball is not the last ball. */
export const MAX_FEED_LAG = 2;

/**
 * How many balls the feed is behind the scorecard: negative when the card is the older one, 0 when
 * either is empty, Infinity when the innings in play has begun and the feed has none of it.
 */
export function feedLag(
  balls: Array<Pick<BallEntry, 'over' | 'ball' | 'extra' | 'inning'>>,
  innings: InningsScore[],
  perOver: number
): number {
  const batted = innings.filter((i) => !i.notStarted);
  if (!batted.length || !balls.length) return 0;
  const current = batted.length - 1;
  const bowled = ballsFrom(batted[current].overs, perOver);
  const latest = Math.max(...balls.map((b) => b.inning ?? current));
  if (latest < current) return bowled ? Infinity : 0;
  const reached = Math.max(
    ...balls
      .filter((b) => (b.inning ?? current) === latest)
      .map((b) => b.over * perOver + (isIllegal(b) ? b.ball - 1 : b.ball))
  );
  return latest > current ? -Math.max(reached, 1) : bowled - reached;
}

/** The last legal ball of an over reads as the next over's start: "66.0", never "65.6". */
export function ballPosition(b: BallEntry, perOver: number): string {
  if (!isIllegal(b) && b.ball >= perOver) return `${b.over + 1}.0`;
  return `${b.over}.${b.ball}`;
}

/**
 * `over` counts completed overs, so deliveries 31.x belong to the 32nd over.
 * The Hundred has no overs; its groups are sets of five.
 */
export function overGroupLabel(over: number, perOver: number): string {
  return perOver === HUNDRED_BALLS_PER_OVER ? `Set ${over + 1}` : `Over ${over + 1}`;
}

export interface BallGroup {
  over: number;
  balls: BallEntry[];
  runs: number;
  /** Legal deliveries still to come in the over in progress. */
  pending: number;
}

/**
 * Deliveries grouped one over per row. Totals come from the full commentary
 * where possible, since the window usually clips its oldest over.
 */
export function groupBalls(
  window: BallEntry[],
  perOver: number,
  allBalls: BallEntry[] = window,
  showPending = true
): BallGroup[] {
  const runsByOver = new Map<string, number>();
  for (const b of allBalls) {
    const k = `${b.inning ?? 0}:${b.over}`;
    runsByOver.set(k, (runsByOver.get(k) ?? 0) + b.runs);
  }

  const groups: Array<{ over: number; inning: number; balls: BallEntry[] }> = [];
  for (const b of window) {
    const last = groups[groups.length - 1];
    if (last && last.over === b.over && last.inning === (b.inning ?? 0)) last.balls.push(b);
    else groups.push({ over: b.over, inning: b.inning ?? 0, balls: [b] });
  }

  return groups.map((g, i) => {
    const legal = g.balls.filter((b) => !isIllegal(b)).length;
    return {
      over: g.over,
      balls: g.balls,
      runs: runsByOver.get(`${g.inning}:${g.over}`) ?? g.balls.reduce((s, b) => s + b.runs, 0),
      pending: showPending && i === groups.length - 1 && legal < perOver ? perOver - legal : 0,
    };
  });
}
