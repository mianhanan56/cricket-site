// Batter v bowler: the deliveries one bowled to the other, found in the matches both played on opposite sides.
import type { CommentaryBall, PlayerSeriesRecord } from '@/types';
import { isKey } from './api';
import { dedupeDeliveries } from './balls';
import { bowlersWicket, countsToward } from './playerBalls';

const keyParam = (raw: string | null) => (raw && isKey(raw) ? raw : '');

export const readMatchupQuery = (q: URLSearchParams) => {
  const bat = keyParam(q.get('bat'));
  const bowl = keyParam(q.get('bowl'));
  const format = q.get('format') ?? '';
  return {
    bat,
    // One player can't face themselves.
    bowl: bowl === bat ? '' : bowl,
    format: /^[a-z0-9-]{1,24}$/.test(format) ? format : '',
  };
};
export const MATCHUP_QUERY_DEFAULTS = { bat: '', bowl: '', format: '' };

export const formatSlug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** A match both played on opposite sides, before its balls are read. */
export interface MatchupCandidate {
  matchId: string;
  date: string | null;
  series: string;
  matchLabel: string;
  format: string;
  batterTeam: string | null;
  bowlerTeam: string | null;
}

/**
 * Matches the batter batted in and the bowler bowled in, for different sides. Teammates are dropped
 * without reading a ball: Babar and Shaheen share most of their matches.
 */
export function sharedMatches(batting: PlayerSeriesRecord[], bowling: PlayerSeriesRecord[]): MatchupCandidate[] {
  const bowledFor = new Map<string, string | null>();
  for (const s of bowling) {
    for (const f of s.formats) for (const i of f.innings) if (i.matchId) bowledFor.set(i.matchId, s.team);
  }
  const out = new Map<string, MatchupCandidate>();
  for (const s of batting) {
    for (const f of s.formats) {
      for (const i of f.innings) {
        if (!i.matchId || out.has(i.matchId) || !bowledFor.has(i.matchId)) continue;
        const bowlerTeam = bowledFor.get(i.matchId) ?? null;
        if (s.team && bowlerTeam && s.team === bowlerTeam) continue;
        out.set(i.matchId, {
          matchId: i.matchId,
          date: i.date,
          series: s.name,
          matchLabel: i.matchLabel,
          format: f.label,
          batterTeam: s.team,
          bowlerTeam,
        });
      }
    }
  }
  return [...out.values()].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
}

export interface MatchupFigures {
  /** Innings they met in: a Test can hold two. */
  innings: number;
  runs: number;
  /** Faced: every delivery but a wide. */
  balls: number;
  dots: number;
  fours: number;
  sixes: number;
  outs: number;
}

export interface Meeting extends MatchupCandidate, MatchupFigures {}

/** Formats with two innings a side; anywhere else a third innings is a super over. */
export const MULTI_INNINGS = new Set(['Test', 'First class']);

/** The bowler's deliveries to the batter in one match, or null when there were none. */
export function meetingFigures(
  all: CommentaryBall[],
  batterId: string,
  bowlerId: string,
  multiInnings = false
): MatchupFigures | null {
  // De-duplicated before filtering: a re-published ball can name a different striker than its stale copy.
  const balls = dedupeDeliveries(all).filter(
    (b) => b.batterId === batterId && b.bowlerId === bowlerId && (multiInnings || (b.inning ?? 0) < 2)
  );
  if (!balls.length) return null;
  const faced = balls.filter((b) => countsToward(b, 'batter'));
  return {
    innings: new Set(balls.map((b) => b.inning ?? 0)).size,
    runs: balls.reduce((sum, b) => sum + b.batRuns, 0),
    balls: faced.length,
    dots: faced.filter((b) => b.batRuns === 0).length,
    fours: balls.filter((b) => b.batRuns === 4).length,
    sixes: balls.filter((b) => b.batRuns === 6).length,
    // The striker's own ball, so a bowler's wicket on it is the batter's; a run out may be the non-striker's.
    outs: balls.filter(bowlersWicket).length,
  };
}

export interface MatchupSummary extends MatchupFigures {
  average: number | null;
  strikeRate: number | null;
  dotPercent: number | null;
}

export function summarise(meetings: MatchupFigures[]): MatchupSummary {
  const sum = (pick: (m: MatchupFigures) => number) => meetings.reduce((t, m) => t + pick(m), 0);
  const runs = sum((m) => m.runs);
  const balls = sum((m) => m.balls);
  const outs = sum((m) => m.outs);
  const dots = sum((m) => m.dots);
  return {
    innings: sum((m) => m.innings),
    runs,
    balls,
    dots,
    fours: sum((m) => m.fours),
    sixes: sum((m) => m.sixes),
    outs,
    average: outs ? runs / outs : null,
    strikeRate: balls ? (runs / balls) * 100 : null,
    dotPercent: balls ? (dots / balls) * 100 : null,
  };
}
