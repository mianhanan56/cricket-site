// The match list decoded: the upstream's row (src/shapes/matches.ts) into the `Match` the site shows.
import {
  DEFAULT_BALLS_PER_OVER,
  HUNDRED_BALLS,
  HUNDRED_BALLS_PER_OVER,
  attributeResult,
  cleanKey,
  inningsBreakNote,
  knockoutStage,
  seriesRef,
  toTeam,
  venueOf,
  type InningsScore,
  type Match,
  type MatchFormat,
  type MatchNote,
  type MatchStatus,
  type Names,
  type PlayerOfMatch,
  type Team,
} from '../shared';
import { decodeMatchNote, pickNote } from './notes';

/** One row of /matches/live. Only the fields we read; meanings checked against live data. */
export interface RawMatch {
  /**
   * Decoded by `decodeMatchNote`: "$a".."$x" from the upstream's status table (older
   * payloads send the bare letter), "^0".."^3" the toss, "&…" compressed result text
   * (not decoded; `statusText` says the same in plain English).
   */
  statusCode?: string;
  /** Qualifier on the status, e.g. "(wet outfield)". */
  statusDetail?: string;
  /** Status or result in words: "Innings Break", "UAE won by 97 runs". */
  statusText?: string;
  team1Key?: string;
  team2Key?: string;
  /** Usually "^"-prefixed. */
  seriesKey?: string;
  venueKey?: string;
  /** Number within the series ("0" or absent when unnumbered), or a "^" code read by `knockoutStage`. */
  matchNumber?: string;
  /** "ODI" | "Test" | "T20" | "List A" | "One Day". Absent on The Hundred and some T10s. */
  format?: string;
  /** The Hundred only (5). */
  ballsPerOver?: number;
  /** Format, state and day in one number — read it through `decodeMatchState`, never as a threshold. */
  packedState?: number;
  /** 1–2 the first innings, 3–6 the second; odd means team 1 is batting. */
  currentInnings?: number;
  /** Multi-day only, "2/1/135": the first figure is the session in play. */
  session?: string;
  /**
   * Innings in batting order: team 1's first, team 2's first, then the two second innings
   * (Tests), team 2's first after a follow-on. "282/6(50.0" — the paren is never closed; a
   * leading "!" is a declaration.
   */
  firstInningsScore?: string;
  secondInningsScore?: string;
  thirdInningsScore?: string;
  fourthInningsScore?: string;
  /** Epoch ms. Occasionally a countdown string ("02h : 23m"). */
  startTime?: number | string;
  /** Only read when `packedState` is missing. */
  finishTime?: number;
  /**
   * Finished matches only: "CO.1GK.65(36).3/30" is player key, team key, batting,
   * bowling. A missing figure is the literal "-^-".
   */
  playerOfMatch?: string;
}

/**
 * The upstream mixes stubs into the list (no teams, nothing else we read) that would decode
 * into a blank card dated today. A real fixture always names both sides.
 */
const isRenderable = (m: RawMatch | null): m is RawMatch =>
  Boolean(m && typeof m === 'object' && cleanKey(m.team1Key) && cleanKey(m.team2Key));

// Longer than anything the list carries. Some of the patterns below slow down badly on a huge string.
const MAX_TEXT = 300;

export const bounded = (m: RawMatch): RawMatch =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, MAX_TEXT) : v]));

/** The real matches in a /matches/live body, by id. Never none: the list always holds days of matches, so that is a fault. */
export function rowsOf(body: unknown): Array<[string, RawMatch]> {
  const all = typeof body === 'object' && body !== null ? Object.entries(body as Record<string, RawMatch | null>) : [];
  const rows = all.flatMap(([id, m]): Array<[string, RawMatch]> => (isRenderable(m) ? [[id, bounded(m)]] : []));
  if (!rows.length) throw new Error('no matches in the list');
  return rows;
}

/** The keys whose names those rows need. */
export const listKeys = (rows: Array<[string, RawMatch]>): Record<keyof Names, string[]> => ({
  t: rows.flatMap(([, m]) => [cleanKey(m.team1Key), cleanKey(m.team2Key)]),
  v: rows.map(([, m]) => cleanKey(m.venueKey)),
  s: rows.map(([, m]) => cleanKey(m.seriesKey)),
  p: rows.map(([, m]) => cleanKey(String(m.playerOfMatch ?? '').split('.')[0])),
});

// `packedState` packs three fields (the upstream's `liveHomeParsingMethod`):
//   format = n % 4            0 T20, 1 ODI, 2 Test, 3 T10/The Hundred
//   state  = ⌊(n % 12) / 4⌋   0 upcoming, 1 live, 2 finished
//   day    = ⌊n / 12⌋ + 1
// Read as a threshold ("8 and up is finished") it ends a Test after its first day.
const STATE_CYCLE = 12;
const FORMAT_SLOTS = 4;

const STATE_STATUS: Record<number, MatchStatus> = {
  0: 'UPCOMING',
  1: 'LIVE',
  2: 'COMPLETED',
};

/** Slot 3 is T10 or The Hundred; `toMatchFormat` tells them apart by `ballsPerOver`. */
const SLOT_FORMAT: Record<number, MatchFormat> = {
  0: 'T20',
  1: 'ODI',
  2: 'TEST',
  3: 'T10',
};

export interface MatchState {
  status: MatchStatus;
  format: MatchFormat;
  /** Day of play, 1-based; always 1 on single-day formats. */
  day: number;
}

/** Unpack `packedState`. Returns null for a value that cannot be one. */
export function decodeMatchState(n: number | undefined): MatchState | null {
  if (n === undefined || !Number.isFinite(n) || n < 0) return null;

  const cycle = Math.floor(n) % STATE_CYCLE;
  const status = STATE_STATUS[Math.floor(cycle / FORMAT_SLOTS)];
  if (!status) return null;

  return {
    status,
    format: SLOT_FORMAT[cycle % FORMAT_SLOTS] ?? 'ODI',
    day: Math.floor(n / STATE_CYCLE) + 1,
  };
}

/**
 * Live / Upcoming / Finished. `packedState` is believed first — it is what the upstream's
 * own site switches on and it holds through stumps, rest days and breaks; `finishTime`
 * and the scores are the fallback for fixtures sent without it.
 */
export function toMatchStatus(m: RawMatch): MatchStatus {
  const state = decodeMatchState(m.packedState);
  const scored = Boolean(m.firstInningsScore || m.secondInningsScore);

  if (state) {
    // A stale "upcoming" over a match with an earlier day or a score is live.
    if (state.status === 'UPCOMING' && (state.day > 1 || scored)) return 'LIVE';
    return state.status;
  }

  if (m.finishTime) return 'COMPLETED';
  return scored ? 'LIVE' : 'UPCOMING';
}

/**
 * Our format from the upstream's label. The Hundred is checked by `ballsPerOver` (it has
 * no label); List A / One Day fold into ODI; `packedState` covers the rest sent bare.
 */
export function toMatchFormat(m: RawMatch): MatchFormat {
  if (m.ballsPerOver) return 'HUNDRED';

  const f = (m.format ?? '').toUpperCase();
  if (f.includes('TEST')) return 'TEST';
  if (f.includes('T10')) return 'T10';
  if (f.includes('HUN')) return 'HUNDRED';
  if (f.includes('T20')) return 'T20';
  if (f.includes('ODI') || f.includes('ONE DAY') || f.includes('LIST')) return 'ODI';

  return decodeMatchState(m.packedState)?.format ?? 'ODI';
}

/** "282/6(50.0" -> 282 for 6 in 50 overs. A "!" marks a declaration, kept as a flag. */
export function parseScore(score: string | undefined, teamShortName: string): InningsScore | null {
  if (!score) return null;

  const trimmed = score.trim();
  const declared = trimmed.includes('!');
  const m = /^(\d+)\/(\d+)\s*\(?\s*([\d.]+)?/.exec(trimmed.replace(/!/g, ''));
  if (!m) return null;

  return {
    teamShortName,
    runs: Number(m[1]),
    wickets: Number(m[2]),
    overs: Number(m[3] ?? 0),
    ...(declared ? { declared } : null),
  };
}

export interface InningsSlot {
  score: string | undefined;
  side: 1 | 2;
  inningsNumber: 1 | 2;
}

/**
 * The four scores in batting order, each with its side and number. `sides` lets a finished match
 * be read from who the result says won; without it a finished follow-on isn't recognised.
 */
export function battingOrder(m: RawMatch, status: MatchStatus, format: MatchFormat, sides: [Team, Team] | null): InningsSlot[] {
  const swap = format === 'TEST' && followedOn(m, sides, status);
  return [
    { score: m.firstInningsScore, side: 1, inningsNumber: 1 },
    { score: m.secondInningsScore, side: 2, inningsNumber: 1 },
    { score: m.thirdInningsScore, side: swap ? 2 : 1, inningsNumber: 2 },
    { score: m.fourthInningsScore, side: swap ? 1 : 2, inningsNumber: 2 },
  ];
}

/**
 * Every innings played or in play. The one in progress comes from `currentInnings`, not
 * from wickets: a declaration or an over limit can close an innings at any wicket count.
 */
function feedInnings(m: RawMatch, home: Team, away: Team, status: MatchStatus, format: MatchFormat): InningsScore[] {
  const pair = (m.currentInnings ?? 1) <= 2 ? 1 : 2;
  const battingSide = (m.currentInnings ?? 1) % 2 === 1 ? 1 : 2;
  const slots = battingOrder(m, status, format, [home, away]);

  const out: InningsScore[] = [];
  const inPlay = status === 'LIVE' ? slots.findIndex((s) => s.inningsNumber === pair && s.side === battingSide) : -1;

  for (const [at, slot] of slots.entries()) {
    const team = slot.side === 1 ? home : away;
    const parsed = parseScore(slot.score, team.shortName);
    if (!parsed) continue;
    // The feed can carry a 0/0 for an innings nobody has batted: the last one after an innings win,
    // or the next one while this one is still on. A live 0/0 before the one in play was forfeited.
    if (isUnplayed(parsed) && (status === 'COMPLETED' || at > inPlay)) continue;

    const current = at === inPlay;

    out.push({
      ...parsed,
      teamId: team.id,
      inningsNumber: slot.inningsNumber,
      phase: current ? 'CURRENT' : 'COMPLETED',
    });
  }

  return out;
}

function sessionOf(raw: string | undefined): number | null {
  const n = Number(raw?.split('/')[0]);
  return Number.isInteger(n) && n >= 1 && n <= 3 ? n : null;
}

export const isUnplayed = (inn: Pick<InningsScore, 'runs' | 'wickets' | 'overs'>): boolean => inn.runs === 0 && inn.wickets === 0 && inn.overs === 0;

/**
 * Did the side batting second go straight back in? The slots assume the sides
 * alternate, so a follow-on swaps the last two. Decided only where the feed proves
 * it: from `currentInnings`, which runs 3 then 6 in a normal match and 4 then 5 after
 * a follow-on (odd is team 1); finished also from who the result says batted last, or
 * once (an innings win).
 */
function followedOn(m: RawMatch, sides: [Team, Team] | null, status: MatchStatus): boolean {
  if (!m.thirdInningsScore) return false;
  const fourth = parseScore(m.fourthInningsScore, '');
  const playedFourth = fourth !== null && !isUnplayed(fourth);
  if (m.currentInnings === 5 || (m.currentInnings === 4 && !playedFourth)) return true;

  if (status === 'LIVE') return m.currentInnings === 3 && playedFourth;
  if (status !== 'COMPLETED' || !sides) return false;

  const [home, away] = sides;
  const { winnerKey, method } = attributeResult(m.statusText, home, away);
  if (!winnerKey) return false;
  if (/innings/i.test(m.statusText ?? '')) return winnerKey === home.id;
  if (!playedFourth || !method) return false;
  const batLast = method === 'CHASED' ? winnerKey : winnerKey === home.id ? away.id : home.id;
  return batLast === home.id;
}

/** Epoch ms, or null for the countdown string the upstream puts on some fixtures. */
export function startOf(m: RawMatch): number | null {
  const ms = Number(m.startTime);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// A match with no readable start is dated now. In steps, or it would count as changed on every read
// and keep the live hub at its fastest cadence.
const NOW_STEP_MS = 10 * 60_000;

const startTimeOf = (m: RawMatch, now: number): string =>
  new Date(startOf(m) ?? Math.floor(now / NOW_STEP_MS) * NOW_STEP_MS).toISOString();

/** The upstream's "this player has no figures of this kind" placeholder. */
const NO_FIGURES = '-^-';

const figures = (raw: string | undefined): string | null =>
  raw && raw !== NO_FIGURES ? raw : null;

/** The match award, or null until the upstream names one (and on washouts). */
function decodePlayerOfMatch(
  m: RawMatch,
  names: Names
): PlayerOfMatch | null {
  const [playerKey, teamKey, batting, bowling] = (m.playerOfMatch ?? '').split('.');
  const player = cleanKey(playerKey);
  if (!player) return null;

  const team = cleanKey(teamKey);

  return {
    id: player,
    // An unresolved key prints as the key: the upstream names the award once, and dropping it is worse.
    name: names.p.get(player)?.name ?? player,
    teamId: team,
    teamShortName: names.t.get(team)?.shortName ?? team,
    batting: figures(batting),
    bowling: figures(bowling),
  };
}

/** One of our matches from an upstream match plus the resolved names. */
export function toMatch(id: string, m: RawMatch, names: Names, now: number): Match {
  const homeTeam = toTeam(m.team1Key, names);
  const awayTeam = toTeam(m.team2Key, names);

  const status = toMatchStatus(m);
  const state = decodeMatchState(m.packedState);
  const format = toMatchFormat(m);
  const innings = feedInnings(m, homeTeam, awayTeam, status, format);
  const perOver =
    m.ballsPerOver === HUNDRED_BALLS_PER_OVER ? HUNDRED_BALLS_PER_OVER : DEFAULT_BALLS_PER_OVER;
  const reported = decodeMatchNote(m, { first: homeTeam.shortName, second: awayTeam.shortName });

  return {
    id,
    homeTeam,
    awayTeam,
    series: seriesRef(cleanKey(m.seriesKey), names),
    format,
    status,
    ...venueOf(m.venueKey, names),
    startTime: startTimeOf(m, now),
    ballsPerOver: perOver,
    // Any `ballsPerOver` marks a 100-ball game; 20 six-ball overs would give a chase 20 balls too many.
    ballsLimit: m.ballsPerOver ? HUNDRED_BALLS : null,
    // `statusText` carries mid-match states too, so it is only a result once the match is over.
    result: status === 'COMPLETED' ? finishedResult(m.statusText, reported) : null,
    // Independent of `status`: a Test at stumps is LIVE with a STUMPS note.
    note: pickNote(
      reported,
      inningsBreakNote(innings, status, format, perOver),
      { innings, format, perOver }
    ),
    matchNumber: Number(m.matchNumber) > 0 ? Number(m.matchNumber) : null,
    stage: knockoutStage(m.matchNumber),
    day: state && state.format === 'TEST' ? state.day : null,
    session: status === 'LIVE' && format === 'TEST' ? sessionOf(m.session) : null,
    playerOfMatch: status === 'COMPLETED' ? decodePlayerOfMatch(m, names) : null,
    scorecard: innings.length ? { innings } : null,
  };
}

// For a while after the finish the upstream can leave the last stoppage in `statusText`
// ("Tea Break" on a won Test).
const STOPPAGE_TEXT = /\b(break|lunch|tea|drinks|stumps|timeout|delay(ed)?|rain|bad light|wet outfield)\b/i;
const RESULT_TEXT = /\b(won|wins?|draw|drawn|tied?|no result|abandon|cancel|super over|forfeit|conceded|awarded)/i;

/** A finished match's result line, or null while the upstream still shows a stoppage there. */
export function resultText(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  return STOPPAGE_TEXT.test(text) && !RESULT_TEXT.test(text) ? null : text;
}

/** The result line, else a coded ending ("$x" is No Result) — never the raw code itself. */
function finishedResult(statusText: string | undefined, note: MatchNote | null): string | null {
  const text = resultText(statusText);
  if (text) return text;
  return note && (note.kind === 'RESULT' || note.kind === 'SUSPENDED') ? note.label : null;
}

/**
 * The whole list. A row that can't be read is left out rather than costing the others theirs, but
 * when most can't the upstream has changed: that is a failure, and readers keep what they have.
 */
export function decodeList(rows: Array<[string, RawMatch]>, names: Names, now: number): Match[] {
  const matches = rows.flatMap(([id, m]) => {
    try {
      return [toMatch(id, m, names, now)];
    } catch (err) {
      console.warn('match unreadable', { id, error: String(err) });
      return [];
    }
  });
  if (matches.length < rows.length / 2) throw new Error('match list unreadable');
  return matches;
}
