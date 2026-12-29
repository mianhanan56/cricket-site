// Whether a break, delay or stumps the Worker reports is still current: the upstream leaves
// them latched long after play resumes. The Worker's match list judges its own with these same
// rules (worker/src/matches/notes.ts); a page holding the ball feed can judge closer.
import type { InningsScore, Match, MatchFormat, MatchNote, MatchNoteKind, MatchStatus } from '@/types';
import { DEFAULT_BALLS_PER_OVER, SCHEDULED_OVERS, ballsFrom, inningsBallLimit } from '../overs';

const TOTAL_INNINGS: Record<MatchFormat, number> = { TEST: 4, ODI: 2, T20: 2, T10: 2, HUNDRED: 2 };

/**
 * Ten down, declared, or the ball quota bowled. `ballsLimit` is a quota the caller
 * derived (a rain-shortened chase), when it has one.
 */
function inningsOver(
  inn: InningsScore,
  format: MatchFormat,
  perOver: number,
  ballsLimit?: number | null
): boolean {
  if (inn.wickets >= 10 || inn.declared) return true;

  const scheduled = SCHEDULED_OVERS[format];
  const limit = ballsLimit ?? (scheduled !== null ? scheduled * perOver : null);
  return limit !== null && ballsFrom(inn.overs, perOver) >= limit;
}

/**
 * An innings break worked out from the scores: /matches/live sends nothing for it
 * (the upstream's own "Players Entering" comes off a Firebase stream we don't read), only
 * a closed innings, no next score and a live state.
 */
export function inningsBreakNote(
  innings: InningsScore[],
  status: MatchStatus,
  format: MatchFormat,
  perOver: number
): MatchNote | null {
  if (status !== 'LIVE') return null;

  // The upstream opens the next innings as an all-zero slot the moment the last one closes; that is the break.
  const played = innings.filter((inn) => inn.overs > 0 || inn.runs > 0 || inn.wickets > 0);
  if (!played.length) return null;

  if (played.length >= TOTAL_INNINGS[format]) return null;
  if (!played.every((inn) => inningsOver(inn, format, perOver))) return null;

  return { label: 'Innings Break', kind: 'BREAK', detail: null, paused: true, betweenInnings: true };
}

/** The stoppages the upstream is known to leave latched on: an interval, and a day's close. */
const LATCH_PRONE_KINDS: ReadonlySet<MatchNoteKind> = new Set(['BREAK', 'STUMPS']);

// Balls arrive 20–30s apart and the shortest interval (drinks) is five minutes,
// so a delivery this recent rules out a break while sitting out a review.
export const PLAY_RESUMED_MS = 150_000;

// Stumps to the next day's first ball is 15 hours at the shortest, so a ball inside this
// window was bowled today and the day has started.
const SAME_DAY_MS = 12 * 3_600_000;

/** The day's start held back ("Start Delayed"), which the upstream leaves up after the first ball. */
export function isStartDelay(note: MatchNote): boolean {
  return note.kind === 'DELAY' && /^(day \d+\W*)?start (of play )?delayed\b/i.test(note.label);
}

/** What is known about the match, for judging a stoppage the upstream reported. */
export interface StoppageCheck {
  innings: InningsScore[];
  format: MatchFormat;
  perOver?: number;
  /** The newest delivery in the ball feed, ISO, for callers that fetched one. */
  lastBallAt?: string | null;
  /** The moment to read `lastBallAt` against — the poll's, not `Date.now()`, so a render stays pure. */
  now?: number | null;
}

/**
 * Is a reported stoppage contradicted by observed play? Three things count: a
 * ball bowled under a toss the upstream says hasn't happened, a delivery seconds ago, and
 * an innings break over an innings part-way through. Where in the over play
 * stopped is deliberately not judged — rain and bad light stop days mid-over.
 */
export function isStaleStoppage(note: MatchNote, check: StoppageCheck): boolean {
  if (!note.paused) return false;

  const perOver = check.perOver || DEFAULT_BALLS_PER_OVER;

  // The toss is a one-time gate, so a single ball settles it.
  if (note.preToss) return check.innings.some(hasPlay);

  const sinceBall = check.lastBallAt && check.now ? check.now - Date.parse(check.lastBallAt) : NaN;

  if (isStartDelay(note)) return sinceBall < SAME_DAY_MS;

  if (!LATCH_PRONE_KINDS.has(note.kind)) return false;

  if (sinceBall < PLAY_RESUMED_MS) return true;

  if (!note.betweenInnings) return false;

  const batted = check.innings.filter((inn) => !inn.notStarted);
  const batting = batted.find((inn) => inn.phase === 'CURRENT') ?? batted[batted.length - 1];
  if (!batting) return false;

  // The quota the side batting is working to — a chase of a shortened innings ends early.
  const limit =
    batting === batted[0]
      ? null
      : inningsBallLimit(batted[0], { format: check.format, ballsLimit: null }, perOver);
  if (inningsOver(batting, check.format, perOver, limit)) return false;

  return ballsFrom(batting.overs, perOver) > 0;
}

/** The feed's note for a match whose ball feed the caller has, less a stoppage play went through. */
export function feedCheckedNote(
  match: Match,
  feed: { innings: InningsScore[]; lastBallAt: string | null; now: number | null }
): MatchNote | null {
  const note = match.note ?? null;
  if (!note) return null;
  const innings = feed.innings.length ? feed.innings : match.scorecard?.innings ?? [];
  const perOver = match.ballsPerOver || DEFAULT_BALLS_PER_OVER;
  const stale = isStaleStoppage(note, { innings, format: match.format, perOver, lastBallAt: feed.lastBallAt, now: feed.now });
  return stale ? inningsBreakNote(innings, match.status, match.format, perOver) : note;
}

function hasPlay(inn: InningsScore): boolean {
  return !inn.notStarted && (inn.overs > 0 || inn.runs > 0 || inn.wickets > 0);
}

export function isLatchProneStoppage(note: MatchNote | null | undefined): boolean {
  return Boolean(note?.paused && (LATCH_PRONE_KINDS.has(note.kind) || isStartDelay(note)));
}
