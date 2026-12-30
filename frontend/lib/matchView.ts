// What the Worker answers about one match (worker/src/match): its card, its newest balls and the
// figures read off them. The site only shows these.
import type { InningsScore, Match, MatchEvent } from '@/types';
import type { FeedItems } from './api/feedRows';
import type { InningsWorm } from './momentum';
import type { CreaseContext, MatchSituation } from './situation';
import type { LiveEquation } from './telemetry';
import type { WinSplit } from './winProbability';

/** A `LiveEquation` with its innings and sides by reference: the view already carries them. */
export interface SentEquation extends Omit<LiveEquation, 'innings' | 'battingTeam' | 'bowlingTeam'> {
  /** Place in the view's innings. */
  at: number;
  battingId: string;
  /** 0..1 of the innings, where the format fixes a length. */
  progress: number | null;
}

/** Read off a live match only. */
export interface MatchFigures {
  equation: SentEquation | null;
  win: WinSplit | null;
  situation: MatchSituation;
  stand: CreaseContext;
}

/** The match so far, for the graph and the key moments. */
export interface MatchStory {
  /** The `stamp` of the view it was read with; a later one means there is more to tell. */
  stamp: string;
  worms: InningsWorm[];
  /** Moments pinned to the graph's over axis. */
  moments: MatchEvent[];
  keyMoments: MatchEvent[];
  /** Balls the graph's axis runs to; null where the format fixes none. */
  ballLimit: number | null;
}

export interface MatchView extends FeedItems {
  /** Null is a finished innings a pushed frame leaves out: the reader has it from the first read. */
  innings: Array<InningsScore | null>;
  /** The newest and oldest feed ids carried; null with no feed. */
  newest: number | null;
  floor: number | null;
  /** Moves with each over, wicket and innings. */
  stamp: string;
  figures: MatchFigures | null;
  /** From the card and the balls carried alone; `/match/story` reads the innings whole. Null in a pushed frame. */
  story: MatchStory | null;
}

/** The equation as the panels take it, with the innings and the sides put back. */
export function equationOf(
  match: Pick<Match, 'homeTeam' | 'awayTeam'>,
  innings: InningsScore[],
  sent: SentEquation | null | undefined
): LiveEquation | null {
  const current = sent && innings[sent.at];
  if (!current) return null;
  const { at: _at, battingId, progress: _progress, ...rest } = sent;
  const battingTeam = battingId === match.awayTeam.id ? match.awayTeam : match.homeTeam;
  return { ...rest, innings: current, battingTeam, bowlingTeam: battingTeam === match.homeTeam ? match.awayTeam : match.homeTeam };
}

/** What a page's HTML carries of a view: the browser reads the rest, and a finished match shows no newest balls. */
export const seedOf = (view: MatchView): MatchView => ({
  ...view,
  balls: view.figures ? view.balls : [],
  events: [],
  overs: [],
  notes: [],
});
