// What happened to a match between two looks at the live list, and the words for it. Read by the
// match list's own rules (src/matches/decode.ts); event keys match frontend/lib/automations.ts,
// so a browser shows one event once however it hears of it.

import { battingOrder, isUnplayed, parseScore, toMatchFormat, toMatchStatus, type RawMatch } from '../matches/decode';
import type { MatchStatus, Team } from '../shared';
import type { Moment } from './rules';

/** What the last look saw, kept per followed match. */
export interface Seen {
  status: MatchStatus;
  /** Most wickets seen down in each of the four score slots: a corrected score can't bring one back. */
  wickets: Array<number | null>;
  /** When the match was first seen finished with no result line yet. */
  overAt?: number;
}

export interface MatchEvent {
  moment: Moment;
  key: string;
  innings?: Innings;
}

export interface MatchNames {
  team1: string;
  team2: string;
  series: string;
}

export interface Alert {
  title: string;
  body: string;
}

interface Innings {
  /** 0–3, the order they were batted. */
  slot: number;
  side: 1 | 2;
  number: 1 | 2;
  runs: number;
  wickets: number;
  overs: number;
  declared: boolean;
}

const MINUTE = 60_000;
// Past these gaps between looks, what changed is history rather than news.
const WICKET_GAP_MS = 10 * MINUTE;
const START_GAP_MS = 40 * MINUTE;
const RESULT_GAP_MS = 3 * 60 * MINUTE;
// The result line can trail the finish; after this the alert goes without it.
const RESULT_WAIT_MS = 3 * MINUTE;
// An innings first seen with more down than this was missing from the list, not just begun.
const FRESH_INNINGS_WICKETS = 2;

/** Sides told apart by the short names alerts use, which is how the list words a result. */
const teamCalled = (id: string, name: string): Team => ({ id, name, shortName: name, country: name });

/** The innings with a ball bowled, in batting order. */
function inningsOf(m: RawMatch, names: MatchNames | null = null): Innings[] {
  const sides: [Team, Team] | null = names && [teamCalled('1', names.team1), teamCalled('2', names.team2)];
  return battingOrder(m, toMatchStatus(m), toMatchFormat(m), sides).flatMap(({ score, side, inningsNumber }, slot) => {
    const read = parseScore(score, '');
    if (!read || isUnplayed(read)) return [];
    const { runs, wickets, overs, declared = false } = read;
    return [{ slot, side, number: inningsNumber, runs, wickets, overs, declared }];
  });
}

/**
 * The events since `was`, `gap` ms ago, and what to remember. A match met for the first time
 * (`was` null) is only learned: what it already shows is not news.
 */
export function detect(id: string, m: RawMatch, was: Seen | null, now: number, gap: number): { seen: Seen; events: MatchEvent[] } {
  const status = toMatchStatus(m);
  const wickets = [0, 1, 2, 3].map((slot) => was?.wickets[slot] ?? null);
  const events: MatchEvent[] = [];

  if (was?.status === 'UPCOMING' && status === 'LIVE' && gap <= START_GAP_MS) {
    events.push({ moment: 'start', key: `start:${id}` });
  }

  for (const inn of inningsOf(m)) {
    const team = inn.side === 1 ? m.team1Key : m.team2Key;
    const down = Math.min(inn.wickets, 10);
    const before = wickets[inn.slot];
    const fell = before === null ? down > 0 && down <= FRESH_INNINGS_WICKETS : down > before;
    // The result says it all when the last wicket ends the match.
    if (was && fell && status === 'LIVE' && gap <= WICKET_GAP_MS) {
      events.push({ moment: 'wicket', key: `wkt:${id}:${team}:${inn.number}:${down}`, innings: inn });
    }
    wickets[inn.slot] = Math.max(before ?? 0, down);
  }

  if (was && was.status !== 'COMPLETED' && status === 'COMPLETED') {
    const overAt = was.overAt ?? now;
    if (!resultOf(m) && now - overAt < RESULT_WAIT_MS) return { seen: { status: was.status, wickets, overAt }, events };
    if (gap <= RESULT_GAP_MS) events.push({ moment: 'result', key: `result:${id}` });
  }
  return { seen: { status, wickets }, events };
}

const RESULT_TEXT = /\b(won|wins?|beat|draw|drawn|tied?|no result|abandon(ed)?|cancel(led)?|super over|forfeit|conceded|awarded)\b/i;
const NAMES_WINNER = /\b(won|wins?|beat)\b/i;
// The status codes that end a match (the rest are breaks and delays).
const ENDINGS: Record<string, string> = {
  i: 'Cancelled due to rain',
  j: 'Cancelled due to bad light',
  k: 'Match cancelled',
  n: 'Match drawn',
  p: 'Match tied',
  q: 'Match abandoned',
  x: 'No result',
};

function resultOf(m: RawMatch): string | null {
  const text = m.statusText?.trim() ?? '';
  if (text && !text.startsWith('$') && RESULT_TEXT.test(text)) return text;
  // "$x", or in older payloads a bare "x".
  const code = /^\$?([a-z])$/i.exec((m.statusCode ?? '').replace('!', '').trim());
  return (code && ENDINGS[code[1].toLowerCase()]) ?? null;
}

const total = (i: Innings) => (i.wickets >= 10 ? `${i.runs}` : `${i.runs}/${i.wickets}${i.declared ? 'd' : ''}`);

function scoreLine(m: RawMatch, names: MatchNames): string {
  const innings = inningsOf(m, names);
  return ([1, 2] as const)
    .map((side) => {
      const batted = innings.filter((i) => i.side === side).sort((a, b) => a.number - b.number);
      return batted.length ? `${side === 1 ? names.team1 : names.team2} ${batted.map(total).join(' & ')}` : null;
    })
    .filter(Boolean)
    .join(' · ');
}

export function wording(event: MatchEvent, m: RawMatch, names: MatchNames): Alert {
  const fixture = `${names.team1} vs ${names.team2}`;
  if (event.moment === 'start') return { title: `${fixture} is live`, body: names.series };
  if (event.moment === 'wicket' && event.innings) {
    const { side, runs, wickets, overs } = event.innings;
    return { title: `Wicket: ${side === 1 ? names.team1 : names.team2} ${runs}/${wickets}`, body: `${fixture} · ${overs} ov` };
  }
  const result = resultOf(m);
  const title = !result ? `${fixture} has finished` : NAMES_WINNER.test(result) ? result : `${fixture}: ${result}`;
  return { title, body: scoreLine(m, names) || names.series };
}
