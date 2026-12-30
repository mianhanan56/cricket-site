import type { InningsScore, Match } from '@/types';
import { isClosed } from './innings';
import { matchStateOf } from './matchState';
import { DEFAULT_BALLS_PER_OVER, SCHEDULED_OVERS, ballsFrom, inningsBallLimit } from './overs';
import { chaseOf, type RevisedTarget } from './telemetry';

export interface WinSplit {
  homePct: number;
  awayPct: number;
  drawPct: number;
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

// A day's play, as the rough innings length a Test projection is scaled against.
const TEST_PROJECTION_OVERS = 90;

// A rain-shortened first innings still projects to the full length: nothing in the feed says it was cut.
function inningsBalls(match: Match, perOver: number): number {
  if (match.ballsLimit) return match.ballsLimit;
  return (SCHEDULED_OVERS[match.format] ?? TEST_PROJECTION_OVERS) * perOver;
}

// Par per ball: 120 off a T10, 150 off a Hundred, 170 off a T20, 280 off an ODI, 350 in a day.
const PAR_PER_BALL: Record<Match['format'], number> = {
  T10: 120 / 60,
  HUNDRED: 150 / 100,
  T20: 170 / 120,
  ODI: 280 / 300,
  TEST: 350 / 540,
};

// The upstream gives the day but not the session, so the day in progress counts as half.
function sessionsLeft(day: number | null | undefined): number {
  const played = Math.min(Math.max(day ?? 1, 1), TEST_DAYS);
  return (TEST_DAYS - played) * SESSIONS_PER_DAY + SESSIONS_PER_DAY / 2;
}

const TEST_DAYS = 5;
const SESSIONS_PER_DAY = 3;

// The draw is weighted first rather than left as a residual, which rated dead draws as 50/50 wins.
function testSplit(
  match: Match,
  batted: InningsScore[]
): { battingPct: number; drawPct: number } {
  const current = batted[batted.length - 1];
  const sessions = sessionsLeft(match.day);
  const wktsInHand = Math.max(0, 10 - current.wickets);

  // Runs the side batting is behind by, across every innings each has batted.
  const ownRuns = batted
    .filter((i) => i.teamId === current.teamId)
    .reduce((sum, i) => sum + i.runs, 0);
  const theirRuns = batted
    .filter((i) => i.teamId !== current.teamId)
    .reduce((sum, i) => sum + i.runs, 0);
  const deficit = theirRuns - ownRuns;

  const fourth = batted.length === 4;

  if (fourth && deficit >= 0) {
    const need = deficit + 1;
    // About 30 overs a session at three an over.
    const gettable = sessions * 90;
    const room = clamp(1 - need / Math.max(gettable, 1), 0, 1);
    const wf = wktsInHand / 10;

    return {
      battingPct: clamp(room * 75 * wf + 5, 2, 95),
      drawPct: clamp((1 - room) * 70 * wf, 3, 90),
    };
  }

  // Time alone rated a Test that was all but lost as an even-money draw; one-sidedness pulls it back.
  const timeDraw = clamp(90 - sessions * 6, 20, 85);
  const dominance = clamp(Math.abs(deficit) / 300, 0, 1);
  const wicketsGone = current.wickets / 10;
  const decisive = clamp(dominance * (0.4 + 0.6 * wicketsGone), 0, 0.85);

  const drawPct = timeDraw * (1 - decisive);
  const edge = clamp(50 - (deficit / 250) * 45, 8, 92);

  return { battingPct: (edge / 100) * (100 - drawPct), drawPct };
}

// How a limited-overs total rates for the side that made it, against par for the balls it had.
function totalRating(runs: number, balls: number, format: Match['format']): number {
  const par = PAR_PER_BALL[format] * balls;
  return clamp(50 + ((runs - par) / par) * 60, 20, 80);
}

// A chase's own scoring rate says little at first, so it takes over from the target's rating across this share of it.
const CHASE_SETTLES = 0.2;

const isBlank = (i: InningsScore): boolean => i.runs === 0 && i.wickets === 0 && !i.overs;

export function winProbability(
  match: Match,
  innings: InningsScore[],
  revised: RevisedTarget | null = null
): WinSplit | null {
  const listed = innings.filter((i) => !i.notStarted);
  // The feed opens the second innings at 0/0 as the first one closes: that is the break.
  const atBreak = match.format !== 'TEST' && listed.length === 2 && isBlank(listed[1]) && !isBlank(listed[0]);
  const batted = atBreak ? listed.slice(0, 1) : listed;
  const inn = batted[batted.length - 1];
  // More than two innings outside a Test are super overs.
  if (!inn || (match.format !== 'TEST' && batted.length > 2)) return null;

  const perOver = match.ballsPerOver || DEFAULT_BALLS_PER_OVER;
  const ballsBowled = ballsFrom(inn.overs ?? 0, perOver);
  const crr = ballsBowled ? inn.runs / (ballsBowled / perOver) : 0;
  const wktsInHand = Math.max(0, 10 - inn.wickets);

  if (match.format === 'TEST') {
    const split = testSplit(match, batted);
    const drawPct = Math.round(clamp(split.drawPct, 0, 90));
    const rest = 100 - drawPct;
    const batting = Math.round(clamp(split.battingPct, 0, rest));
    const homePct = isHome(inn, match) ? batting : rest - batting;

    return { homePct, drawPct, awayPct: rest - homePct };
  }

  const chase = batted.length === 2 ? chaseOf(batted[0], inn, match, perOver, revised) : null;

  let battingPct: number;

  if (chase && chase.limit !== null) {
    const need = chase.target - inn.runs;
    const ballsLeft = chase.limit - ballsBowled;
    if (need <= 0) battingPct = 99;
    else if (ballsLeft <= 0) battingPct = 1;
    else {
      const rrr = need / (ballsLeft / perOver);
      const rate = clamp(50 + (crr - rrr) * 8, 5, 95);
      const wf = wktsInHand / 10;
      const inPlay = clamp(rate * wf + 20 * (1 - wf), 3, 97);
      const settled = clamp(ballsBowled / (chase.limit * CHASE_SETTLES), 0, 1);
      const opening = 100 - totalRating(chase.target - 1, chase.limit, match.format);
      battingPct = inPlay * settled + opening * (1 - settled);
    }
  } else {
    // Once the innings is over its total stands: no projection, and wickets in hand no longer count.
    const between = atBreak || matchStateOf(match).family === 'transition';
    const over = between || isClosed(inn);
    const totalBalls = (over ? inningsBallLimit(inn, match, perOver) : null) ?? inningsBalls(match, perOver);
    const projected = over ? inn.runs : crr * (totalBalls / perOver);
    const scoreFactor = totalRating(projected, totalBalls, match.format);
    if (between && revised && revised.target > 0 && revised.balls > 0) battingPct = totalRating(revised.target - 1, revised.balls, match.format);
    else battingPct = over ? scoreFactor : clamp(scoreFactor * 0.7 + (wktsInHand / 10) * 30, 15, 85);
  }

  const homePct = Math.round(isHome(inn, match) ? battingPct : 100 - battingPct);
  return { homePct, awayPct: 100 - homePct, drawPct: 0 };
}

// Some sources resolve no team id, so the short name is the fallback.
function isHome(inn: InningsScore, match: Match): boolean {
  return inn.teamId !== undefined
    ? inn.teamId === match.homeTeam.id
    : inn.teamShortName === match.homeTeam.shortName;
}
