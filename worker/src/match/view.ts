// One match as the site shows it: its card and newest balls read together, and the figures worked
// out from them once here. Used by the live hub (pushed) and by `/match/view` (read).
import type { ReadNames } from '../matches/names';
import { resolveNames } from '../matches/names';
import {
  DEFAULT_BALLS_PER_OVER,
  HUNDRED_BALLS,
  HUNDRED_BALLS_PER_OVER,
  SCHEDULED_OVERS,
  axisMoments,
  cardBehind,
  creaseContext,
  dedupeDeliveries,
  feedFromRows,
  inningsBallLimit,
  inningsProgress,
  inningsWorms,
  isDelivery,
  keyMoments,
  liveEquation,
  matchSituation,
  regulationInnings,
  settleCard,
  targetFromFeed,
  winProbability,
  withoutMistakenClose,
  type ApiFeedRow,
  type CommentaryBall,
  type InningsScore,
  type Match,
  type MatchEvent,
  type MatchFigures,
  type MatchFormat,
  type MatchStory,
  type MatchView,
  type OverSummary,
} from '../shared';
import { cardKeys, decodeCard, inningsRows } from './card';

/** How a view reads its parts: the hub goes to the upstream, the HTTP routes through the edge cache. */
export interface ViewReads {
  card(key: string): Promise<unknown>;
  /** A page of about ten feed rows, newest first; `before` is an older page's cursor. */
  page(key: string, before?: number): Promise<ApiFeedRow[]>;
  /** The target rows of one innings' whole feed. */
  targets(key: string, inning: number): Promise<MatchEvent[]>;
  names: ReadNames;
}

/** What a view needs to know of the match itself. */
export type ViewMatch = Pick<Match, 'format' | 'ballsPerOver' | 'ballsLimit'>;

export const formatOf = (format: MatchFormat): ViewMatch =>
  format === 'HUNDRED'
    ? { format, ballsPerOver: HUNDRED_BALLS_PER_OVER, ballsLimit: HUNDRED_BALLS }
    : { format, ballsPerOver: DEFAULT_BALLS_PER_OVER, ballsLimit: null };

// The recent-overs strip shows three overs and the pulse reads 18 balls: a fourth over begun means the third is whole.
const MIN_BALLS = 18;
const MIN_OVERS = 4;
const MAX_PAGES = 5;
const MAX_ROWS = 60;
const TAIL_BALLS = 12;
/** Matches remembered between looks. */
const MAX_HELD = 40;
// The upstream answers with an older copy now and then; one that stays is a scorer's correction.
const OLDER_COPIES = 3;
const TARGET_RETRY_MS = 30_000;
/** A finished innings unchanged this long is left out of a pushed frame. */
const STEADY_MS = 60_000;

// The most reads one look can take: the card, its names and a page of balls, then what is catching up.
const LOOK_READS = 3;
const CATCH_UP_READS = MAX_PAGES - 1;
const TARGET_READS = 2;

interface Held {
  /** As last listed, for a match that has since left the list. */
  about: ViewMatch | null;
  /** The balls an over `innings` was counted in. */
  perOver: number;
  /** Whether the last look got both the card and the balls. */
  whole: boolean;
  chasing: boolean;
  rows: ApiFeedRow[];
  innings: InningsScore[];
  older: number;
  targets: Map<string, MatchEvent>;
  /** When the innings feeds may be asked for a chase's target; Infinity once answered, until balls are missed. */
  targetsDue: number;
  /** Each finished innings as last seen, and since when. */
  steady: Map<number, { json: string; since: number }>;
}

const idOf = (row: ApiFeedRow): number => Number(row.id);

export class ViewDesk {
  private readonly held = new Map<string, Held>();

  /** The most upstream reads the next look at this match can take. */
  cost(key: string, now: number): number {
    const held = this.held.get(key);
    if (!held?.whole) return LOOK_READS + CATCH_UP_READS + TARGET_READS;
    return LOOK_READS + (held.chasing && now >= held.targetsDue ? TARGET_READS : 0);
  }

  forget(key: string): void {
    this.held.delete(key);
  }

  /** `match` is the server's own copy, or null once it has left the list; `known` stands in for its format. */
  async view(key: string, match: Match | null, known: ViewMatch | null, reads: ViewReads, now: number): Promise<MatchView> {
    const held = this.take(key);
    if (match) held.about = { format: match.format, ballsPerOver: match.ballsPerOver, ballsLimit: match.ballsLimit };
    const about = held.about ?? known;
    if (!about) throw new Error('match unknown');
    const perOver = about.ballsPerOver || DEFAULT_BALLS_PER_OVER;
    const [card, rows] = await Promise.allSettled([this.readCard(key, match, perOver, reads), walk(key, reads, held.rows)]);
    held.whole = card.status === 'fulfilled' && rows.status === 'fulfilled';
    if (held.perOver !== perOver) Object.assign(held, { perOver, innings: [], older: 0, steady: new Map() });
    // Sent on, a view with no card would stand in for the good one the caches hold.
    if (card.status === 'rejected' && (rows.status === 'rejected' || !held.innings.length)) throw card.reason;

    // An empty card is no correction of one that had innings.
    if (card.status === 'fulfilled' && (card.value.length || !held.innings.length)) {
      if (held.innings.length && cardBehind(card.value, held.innings, perOver) && held.older < OLDER_COPIES) held.older += 1;
      else {
        held.innings = card.value;
        held.older = 0;
      }
    }
    if (rows.status === 'fulfilled') {
      const top = held.rows[0];
      // Balls were missed, and a revised target may have been among them.
      if (rows.value.length && !rows.value.some((r) => idOf(r) === (top && idOf(top)))) held.targetsDue = 0;
      held.rows = rows.value;
    }

    const innings = settleCard(held.innings, match?.scorecard?.innings);
    const items = feedFromRows(held.rows);
    const balls = dedupeDeliveries(items.balls);
    const events = withoutMistakenClose(items.events, balls);
    const started = innings.filter((i) => !i.notStarted);
    const live = match?.status === 'LIVE';

    held.chasing = live && about.format !== 'TEST' && started.length === 2;
    if (held.chasing) await readTargets(key, held, reads, now);
    // A target the upstream has withdrawn is sent again under its id, marked as not shown.
    for (const row of held.rows) if (row.type === 'tc' && row.shown === 0) held.targets.delete(String(row.id));
    for (const e of events) if (e.kind === 'TARGET') held.targets.set(e.id, e);

    const story = innings.length ? storyOf(about, innings, { ...items, balls, events }) : null;
    return {
      innings,
      balls,
      events,
      overs: items.overs,
      notes: withoutMistakenClose(items.notes, balls),
      newest: held.rows.length ? idOf(held.rows[0]) : null,
      floor: held.rows.length ? idOf(held.rows[held.rows.length - 1]) : null,
      stamp: stampOf(innings),
      figures: live && started.length ? figuresOf(match, innings, withoutMistakenClose([...held.targets.values()], balls)) : null,
      story,
    };
  }

  /** The view as pushed: the newest balls, no story, and null for a finished innings that has long stood. */
  tail(key: string, view: MatchView, now: number): MatchView {
    const steady = this.held.get(key)?.steady ?? new Map<number, { json: string; since: number }>();
    const last = view.innings.reduce((at, i, n) => (i && !i.notStarted ? n : at), -1);
    const innings = view.innings.map((inn, n) => {
      if (n >= last) return inn;
      const json = JSON.stringify(inn);
      const was = steady.get(n);
      if (was?.json === json) return now - was.since >= STEADY_MS ? null : inn;
      steady.set(n, { json, since: now });
      return inn;
    });
    const floor = view.balls.length > TAIL_BALLS ? Number(view.balls[TAIL_BALLS - 1].id) : view.floor;
    const recent = <T extends { id: string }>(items: T[]) => items.filter((i) => floor === null || !(Number(i.id) < floor));
    return {
      ...view,
      innings,
      balls: recent(view.balls),
      events: recent(view.events),
      overs: recent(view.overs),
      notes: recent(view.notes),
      floor,
      story: null,
    };
  }

  private take(key: string): Held {
    const held = this.held.get(key) ?? {
      about: null,
      perOver: 0,
      whole: false,
      chasing: false,
      rows: [],
      innings: [],
      older: 0,
      targets: new Map(),
      targetsDue: 0,
      steady: new Map(),
    };
    this.held.delete(key);
    this.held.set(key, held);
    if (this.held.size > MAX_HELD) this.held.delete(this.held.keys().next().value as string);
    return held;
  }

  private async readCard(key: string, match: Match | null, perOver: number, reads: ViewReads): Promise<InningsScore[]> {
    return readCard(await reads.card(key), { ballsPerOver: perOver, status: match?.status }, reads.names);
  }
}

/** A raw card decoded with its names. Rejects while they can't be read: a card of bare keys is worse than the last good one. */
export async function readCard(
  body: unknown,
  opts: { ballsPerOver?: number | null; status?: Match['status'] },
  readNames: ReadNames
): Promise<InningsScore[]> {
  const rows = inningsRows(body);
  const { names, complete } = await resolveNames({ ...cardKeys(rows), v: [], s: [] }, readNames);
  if (!complete) throw new Error('names unavailable');
  return decodeCard(rows, names, opts);
}

/**
 * The newest rows, joined to those `held`: pages back until they meet, or until there are balls enough.
 * Held rows the walk didn't reach are dropped, since balls are missing in between.
 */
export async function walk(key: string, reads: Pick<ViewReads, 'page'>, held: ApiFeedRow[]): Promise<ApiFeedRow[]> {
  const rows = new Map<number, ApiFeedRow>();
  const meet = held.length ? idOf(held[0]) : null;
  let joined = false;
  let balls = 0;
  const overs = new Set<string>();
  let before: number | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    let batch: ApiFeedRow[];
    try {
      batch = await reads.page(key, before);
    } catch (err) {
      if (!page) throw err;
      break;
    }
    const fresh = batch.filter((r) => Number.isFinite(idOf(r)) && !rows.has(idOf(r)));
    if (!fresh.length) break;
    for (const r of fresh) {
      rows.set(idOf(r), r);
      if (isDelivery(r)) {
        balls += 1;
        overs.add(`${r.inning ?? 0}:${String(r.over).split('.')[0]}`);
      }
      if (meet !== null && idOf(r) <= meet) joined = true;
    }
    if (joined || (balls >= MIN_BALLS && overs.size >= MIN_OVERS)) break;
    before = idOf(batch[batch.length - 1]);
  }

  // An empty answer for a feed that had rows is the upstream's hiccup, not a feed wiped.
  if (joined || !rows.size) for (const r of held) if (!rows.has(idOf(r))) rows.set(idOf(r), r);
  return [...rows.values()].sort((a, b) => idOf(b) - idOf(a)).slice(0, MAX_ROWS);
}

/** A revised target is stated once, as the chase opens: too far back for the newest rows. */
async function readTargets(key: string, held: Held, reads: ViewReads, now: number): Promise<void> {
  if (now < held.targetsDue) return;
  held.targetsDue = now + TARGET_RETRY_MS;
  let answered = true;
  // Filed under the chase, or under the innings before it.
  for (const inning of [1, 0]) {
    try {
      const rows = await reads.targets(key, inning);
      for (const e of rows) if (!held.targets.has(e.id)) held.targets.set(e.id, e);
      if (rows.length) break;
    } catch {
      // First innings + 1 stands meanwhile.
      answered = false;
    }
  }
  if (answered || held.targets.size) held.targetsDue = Infinity;
}

function figuresOf(match: Match, innings: InningsScore[], targets: MatchEvent[]): MatchFigures {
  const revised = targetFromFeed(targets);
  const eq = liveEquation(match, innings, revised);
  const at = eq ? innings.indexOf(eq.innings) : -1;
  let equation: MatchFigures['equation'] = null;
  if (eq && at >= 0) {
    const { innings: _innings, battingTeam, bowlingTeam: _bowling, ...rest } = eq;
    equation = { ...rest, at, battingId: battingTeam.id, progress: inningsProgress(match, innings, revised) };
  }
  return {
    equation,
    win: winProbability(match, innings, revised),
    situation: matchSituation(match, innings),
    stand: creaseContext(innings),
  };
}

function stampOf(innings: InningsScore[]): string {
  const batted = innings.filter((i) => !i.notStarted);
  const last = batted[batted.length - 1];
  return last ? `${batted.length}:${last.wickets}:${Math.floor(last.overs)}` : '';
}

type StoryBall = Pick<CommentaryBall, 'id' | 'inning' | 'over' | 'ball' | 'runs' | 'batRuns' | 'extra' | 'isWicket'>;

/** One innings' feed, or the part of it read, less what the story has no use for. */
export interface Brief {
  overs: OverSummary[];
  events: MatchEvent[];
  balls: StoryBall[];
}

export function briefOf(rows: ApiFeedRow[]): Brief {
  // Written notes are most of a long feed's text, and no moment. A whole innings comes oldest first.
  const { overs, events, balls } = feedFromRows(rows.filter((r) => r.type !== 't').sort((a, b) => idOf(b) - idOf(a)));
  return {
    overs,
    events,
    balls: dedupeDeliveries(balls).map(({ id, inning, over, ball, runs, batRuns, extra, isWicket }) => ({ id, inning, over, ball, runs, batRuns, extra, isWicket })),
  };
}

export function storyOf(match: ViewMatch, innings: InningsScore[], { overs, events, balls }: Brief): MatchStory {
  const perOver = match.ballsPerOver || DEFAULT_BALLS_PER_OVER;
  // The feed files the same target under both innings.
  const targets = new Set<string>();
  const played = withoutMistakenClose(events, balls).filter((e) => {
    if (e.kind !== 'TARGET') return e.kind !== 'NOTE';
    const repeat = targets.has(e.text ?? '');
    targets.add(e.text ?? '');
    return !repeat;
  });
  const batted = innings.filter((i) => !i.notStarted);
  const scheduled = SCHEDULED_OVERS[match.format];
  return {
    stamp: stampOf(innings),
    worms: inningsWorms(regulationInnings(innings, match.format), overs, balls, perOver),
    moments: axisMoments(played),
    keyMoments: keyMoments(played, innings),
    ballLimit:
      scheduled === null || !batted.length
        ? null
        : (match.ballsLimit ?? (batted.length > 1 ? inningsBallLimit(batted[0], match, perOver) : null) ?? scheduled * perOver),
  };
}

/** The innings a story reads whole: a Test's one in play, any other match's two. */
export function storyInnings(match: ViewMatch, innings: InningsScore[]): number[] {
  const batted = innings.filter((i) => !i.notStarted).length;
  if (match.format === 'TEST') return batted ? [batted - 1] : [];
  return [0, 1].filter((n) => n < batted);
}
