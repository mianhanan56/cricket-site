// What the upstream reports as having stopped play, and which of it to believe. Its status table
// (`statusCode`) is the only structured source; anything not in it or in `statusText` is not
// reported. A stoppage stays latched long after play resumes, so the hub watches the scores under it.
import {
  DEFAULT_BALLS_PER_OVER,
  PLAY_RESUMED_MS,
  ballsFrom,
  inningsBreakNote,
  isLatchProneStoppage,
  isStaleStoppage,
  isStartDelay,
  type Match,
  type MatchNote,
  type MatchNoteKind,
  type StoppageCheck,
} from '../shared';
import type { RawMatch } from './decode';

interface NoteSpec {
  label: string;
  kind: MatchNoteKind;
  /** Play is stopped but the match lives on. */
  paused: boolean;
  /** The gap between two innings, rather than an interval inside one. */
  betweenInnings?: boolean;
  /** The toss has not been made yet. */
  preToss?: boolean;
}

/** The upstream's status codes (the letter after "$"), labels verbatim from their bundle. */
const NOTE_CODES: Record<string, NoteSpec> = {
  a: { label: 'Innings Break', kind: 'BREAK', paused: true, betweenInnings: true },
  b: { label: 'Drinks Break', kind: 'BREAK', paused: true },
  c: { label: 'Lunch Break', kind: 'BREAK', paused: true },
  d: { label: 'Tea Break', kind: 'BREAK', paused: true },
  e: { label: 'Break', kind: 'BREAK', paused: true },
  f: { label: 'Rain Delay', kind: 'DELAY', paused: true },
  g: { label: 'Low Light Delay', kind: 'DELAY', paused: true },
  h: { label: 'Match Paused', kind: 'SUSPENDED', paused: true },
  i: { label: 'Cancelled due to rain', kind: 'SUSPENDED', paused: false },
  j: { label: 'Cancelled due to low light', kind: 'SUSPENDED', paused: false },
  k: { label: 'Match Cancelled', kind: 'SUSPENDED', paused: false },
  l: { label: 'Stumps', kind: 'STUMPS', paused: true },
  m: { label: 'Timeout', kind: 'BREAK', paused: true },
  n: { label: 'Match Drawn', kind: 'RESULT', paused: false },
  o: { label: 'Super Over', kind: 'RESULT', paused: false },
  p: { label: 'Match Tied', kind: 'RESULT', paused: false },
  q: { label: 'Abandoned', kind: 'SUSPENDED', paused: false },
  r: { label: 'Rescheduled', kind: 'SUSPENDED', paused: false },
  s: { label: 'Toss delayed', kind: 'DELAY', paused: true, preToss: true },
  t: { label: 'Toss delayed due to rain', kind: 'DELAY', paused: true, preToss: true },
  u: { label: 'Toss delayed due to bad weather', kind: 'DELAY', paused: true, preToss: true },
  v: { label: 'Toss delayed due to low light', kind: 'DELAY', paused: true, preToss: true },
  w: { label: 'Toss delayed due to wet outfield', kind: 'DELAY', paused: true, preToss: true },
  x: { label: 'No Result', kind: 'RESULT', paused: false },
};

/** `statusCode` "^0".."^3": which side won the toss and what they chose. */
const TOSS_CODES: Record<string, { side: 1 | 2; choice: 'bat' | 'bowl' }> = {
  '0': { side: 1, choice: 'bat' },
  '1': { side: 1, choice: 'bowl' },
  '2': { side: 2, choice: 'bat' },
  '3': { side: 2, choice: 'bowl' },
};

// Tone only, for statuses the upstream sends as free text: the label shown is always
// the upstream's own string, and an unrecognised one still shows, as INFO.
// Word starts throughout: team names carry these letters ("Team", "Bahrain", "Ukraine").
const NOTE_TEXT_KINDS: ReadonlyArray<[RegExp, MatchNoteKind]> = [
  [/\b(stumps|day'?s play)/i, 'STUMPS'],
  [/\b(break|drinks|lunch|tea|timeout)\b/i, 'BREAK'],
  [/\b(delay|rain|wet|light|weather|suspend)/i, 'DELAY'],
  [/\b(abandon|cancel|no result)/i, 'SUSPENDED'],
  [/\b(drawn|tied|super over)/i, 'RESULT'],
  [/\btoss\b/i, 'TOSS'],
];

/** Text kinds that stop play. A toss or "Day 2 - Session 1" is not a pause, and nothing would clear it. */
const PAUSED_TEXT_KINDS: ReadonlySet<MatchNoteKind> = new Set(['BREAK', 'DELAY', 'STUMPS']);

function looksLikeResult(text: string): boolean {
  return /won by|won the match|beat |wins? by/i.test(text);
}

/**
 * The match's own account of what is happening now, or null when it is just
 * cricket. `statusCode` wins over `statusText`, which carries the statuses the upstream
 * has no code for ("Start Delayed"), minus result text.
 */
export function decodeMatchNote(
  m: RawMatch,
  teams: { first?: string; second?: string } = {}
): MatchNote | null {
  const detail = m.statusDetail?.trim() || null;
  // A "!" is a display marker in the upstream's own renderer, not part of the code.
  const raw = (m.statusCode ?? '').replace('!', '').trim();

  if (raw.startsWith('^')) {
    const toss = Object.hasOwn(TOSS_CODES, raw.slice(1)) ? TOSS_CODES[raw.slice(1)] : undefined;
    const side = toss && (toss.side === 1 ? teams.first : teams.second);
    if (toss && side) {
      return {
        label: `${side} won the toss and chose to ${toss.choice}`,
        kind: 'TOSS',
        detail,
        paused: false,
      };
    }
  }

  // "$l" or a bare "l" is a code; anything longer is a word and goes to the `statusText` path.
  if (raw && !raw.startsWith('&')) {
    const letter = raw.startsWith('$') ? raw.slice(1) : raw;
    const spec = letter.length === 1 ? NOTE_CODES[letter.toLowerCase()] : undefined;
    if (spec) {
      // "Toss delayed due to wet outfield" already carries the "(wet outfield)" qualifier.
      const said = detail && spec.label.toLowerCase().includes(detail.replace(/[()]/g, '').trim().toLowerCase());
      return {
        label: spec.label,
        kind: spec.kind,
        detail: said ? null : detail,
        paused: spec.paused,
        ...(spec.betweenInnings ? { betweenInnings: true } : null),
        ...(spec.preToss ? { preToss: true } : null),
      };
    }
  }

  const text = m.statusText?.trim();
  if (!text || looksLikeResult(text)) return null;

  const kind = NOTE_TEXT_KINDS.find(([pattern]) => pattern.test(text))?.[1] ?? 'INFO';
  return {
    label: text,
    kind,
    detail,
    paused: PAUSED_TEXT_KINDS.has(kind),
    fromText: true,
    // The upstream latches its longest innings break as text with no code beside it.
    ...(/innings\s*break/i.test(text) ? { betweenInnings: true } : null),
    // Only on a DELAY: the TOSS kind is the toss having happened.
    ...(kind === 'DELAY' && /toss/i.test(text) ? { preToss: true } : null),
  };
}

/** One watched match: the stoppage it is reporting, and whether play went on under it. */
export interface StoppageWatch {
  label: string;
  signature: string;
  /** When the score last moved while this same stoppage stood. */
  movedAt: number | null;
  /** How many separate times it moved. */
  moves: number;
  /** When the score was last seen to change, or the watch began. */
  stillSince: number;
  /** Balls bowled when the watch began. */
  balls?: number;
}

// One move can be the ball the note was called on, arriving a poll late; this
// many is an innings being played under a label the upstream never took down.
const LATCHED_AFTER_MOVES = 3;
// A label given up on is believed again once the score has stood still this long: "Stumps" left up
// through a day's play is true again that night.
const BELIEVED_AGAIN_MS = 60 * 60_000;

/** Every score on the board — what a break is supposed to hold still. */
export function scoreSignature(match: Match): string {
  return (match.scorecard?.innings ?? [])
    .map((inn) => `${inn.runs}/${inn.wickets}@${inn.overs}`)
    .join('|');
}

function ballsBowled(match: Match): number {
  const perOver = match.ballsPerOver || DEFAULT_BALLS_PER_OVER;
  return (match.scorecard?.innings ?? []).reduce((sum, inn) => sum + ballsFrom(inn.overs, perOver), 0);
}

/**
 * Drop stoppages the caller has watched play carry through, for the match list,
 * which has no ball feed: the poll is the clock. Movement only counts against a
 * stoppage already showing at the previous poll (so the last ball before lunch
 * doesn't cancel lunch), and only for PLAY_RESUMED_MS once the score settles.
 * `watch` is the caller's memory of the previous poll and is updated in place. An empty one
 * reads as a first look: a text-only break is held back until the score has stood still.
 */
export function clearResumedStoppages(
  matches: Match[],
  watch: Map<string, StoppageWatch>,
  now: number
): Match[] {
  const live = new Set(matches.map((m) => m.id));
  for (const id of watch.keys()) {
    if (!live.has(id)) watch.delete(id);
  }

  return matches.map((match) => {
    if (!isLatchProneStoppage(match.note)) {
      watch.delete(match.id);
      return match;
    }

    const label = match.note!.label;
    const signature = scoreSignature(match);
    // The reported stoppage was picked over a derived innings break, which the scores may still show.
    const dropped = (): Match => ({
      ...match,
      note: inningsBreakNote(match.scorecard?.innings ?? [], match.status, match.format, match.ballsPerOver || DEFAULT_BALLS_PER_OVER),
    });
    const seen = watch.get(match.id);
    const fresh = !seen || seen.label !== label;

    // Nothing is bowled before a day starts, so a ball bowled under "Start Delayed" ends it for good.
    // Balls, not the score: a declaration or a scorer's fix moves the score with none bowled.
    if (isStartDelay(match.note!)) {
      const balls = ballsBowled(match);
      if (fresh) watch.set(match.id, { label, signature, movedAt: null, moves: 0, stillSince: now, balls });
      return !fresh && balls > (seen.balls ?? balls) ? dropped() : match;
    }

    // A text-only status must first be borne out by the score holding still:
    // on first sight nothing says whether it is current or hours old.
    const unconfirmed = (stillSince: number) => Boolean(match.note!.fromText) && now - stillSince < PLAY_RESUMED_MS;

    if (fresh) {
      watch.set(match.id, { label, signature, movedAt: null, moves: 0, stillSince: now });
      return unconfirmed(now) ? dropped() : match;
    }

    const moved = seen.signature !== signature;
    const stillSince = moved ? now : seen.stillSince;
    const settled = now - stillSince >= BELIEVED_AGAIN_MS;
    const movedAt = moved ? now : seen.movedAt;
    const moves = settled ? 0 : seen.moves + (moved ? 1 : 0);
    watch.set(match.id, { label, signature, movedAt, moves, stillSince });

    const latched = moves >= LATCHED_AFTER_MOVES;
    return latched || (movedAt !== null && now - movedAt < PLAY_RESUMED_MS) || unconfirmed(stillSince)
      ? dropped()
      : match;
  });
}

// Past this gap between looks a watch says nothing: a new "Stumps" would read as last night's, played through.
const WATCH_GAP_MS = 3 * 60_000;
// How old a kept copy may get while nothing in it changes.
const KEEP_EVERY_MS = 60_000;
// A label already given up on isn't followed ball by ball: its stored score may lag by this much.
const KEEP_LATCHED_EVERY_MS = 10 * 60_000;
// Once play looks over the exact score is stored, or a restart would take it for a move.
const PLAY_OVER_MS = 5 * 60_000;

export interface KeptWatch {
  at: number;
  matches: Array<[string, StoppageWatch]>;
}

/** The breaks being watched across looks at the list, in a form that can outlive the object watching. */
export class BreakWatch {
  private readonly matches = new Map<string, StoppageWatch>();
  private at = 0;
  private kept = { at: 0, text: '[]', matches: new Map<string, StoppageWatch>() };

  /** `matches` without the breaks play has gone on under. */
  judge(matches: Match[], now: number): Match[] {
    if (now - this.at > WATCH_GAP_MS) this.matches.clear();
    this.at = now;
    return clearResumedStoppages(matches, this.matches, now);
  }

  restore(kept: KeptWatch | undefined): void {
    if (!kept || this.at) return;
    this.at = kept.at;
    this.kept = { at: kept.at, text: JSON.stringify(kept.matches), matches: new Map(kept.matches) };
    for (const [id, watch] of kept.matches) this.matches.set(id, watch);
  }

  /** What to store, or null while the stored copy will do. */
  toKeep(): KeptWatch | null {
    const matches = [...this.matches].map(([id, w]): [string, StoppageWatch] => {
      const was = this.kept.matches.get(id);
      const lags =
        w.moves >= LATCHED_AFTER_MOVES &&
        was?.label === w.label &&
        was.moves >= LATCHED_AFTER_MOVES &&
        this.at - w.stillSince < PLAY_OVER_MS &&
        w.stillSince - was.stillSince < KEEP_LATCHED_EVERY_MS;
      return [id, lags ? was : w];
    });
    const text = JSON.stringify(matches);
    if (text === this.kept.text && (!matches.length || this.at - this.kept.at < KEEP_EVERY_MS)) return null;
    this.kept = { at: this.at, text, matches: new Map(matches) };
    return { at: this.at, matches };
  }
}

/**
 * Which account of the match state to show. A reported stoppage wins unless play
 * has overtaken it; otherwise a derived innings break beats a non-stoppage note
 * (the upstream leaves the toss in `statusCode` for the whole first innings).
 */
export function pickNote(
  reported: MatchNote | null,
  derived: MatchNote | null,
  check: StoppageCheck
): MatchNote | null {
  const current = reported && isStaleStoppage(reported, check) ? null : reported;

  if (current?.paused) return current;
  return derived ?? current;
}
