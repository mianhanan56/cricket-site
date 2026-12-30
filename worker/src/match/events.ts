// The moments readers can be alerted to, seen once here for every open tab: the list's (starts,
// wickets, team marks, close chases, stoppages, results) and the ball feed's (sixes, fours, batters'
// marks). Alerts for a closed site have their own look (src/push/detect.ts), with the same keys.
import {
  DEFAULT_BALLS_PER_OVER,
  ballsFrom,
  feedFromRows,
  formatTeamScore,
  inningsFor,
  isChaseTight,
  isStartDelay,
  liveEquation,
  matchStateOf,
  type ApiFeedRow,
  type LiveEvent,
  type Match,
  type MatchStatus,
} from '../shared';

const MINUTE = 60_000;
/** Past this gap between looks, what changed is history rather than news. */
const GAP_MS = 5 * MINUTE;
/** How long an event stays on the board for a reader whose connection dropped. */
const KEEP_MS = 10 * MINUTE;
const MAX_KEPT = 100;
/** How often the stored copy is dated again while nothing changes, so a restarted hub can tell it is recent. */
const KEEP_EVERY_MS = MINUTE;
// The result line can trail the finish; after this the alert goes without it.
const RESULT_WAIT_MS = 3 * MINUTE;
// An innings first seen with more down than this was missing from the list, not just begun.
const FRESH_INNINGS_WICKETS = 2;
// The higher first: passing both between two looks is one alert.
const MARKS = [100, 50];
const STOPPAGES = new Set(['interval', 'transition', 'dormant', 'weather', 'hold']);

/** What the last look saw of one match. */
interface Seen {
  status: MatchStatus;
  /** Most wickets down and highest mark reached, by "<team>:<innings>": a corrected score can't bring one back. */
  innings: Record<string, [wickets: number, mark: number]>;
  /** Whether the chase is behind its rate; null while there is no rate. */
  tight: boolean | null;
  /** The stoppage showing, if any, and the balls bowled when each delay was last announced. */
  stop: string | null;
  stops: Record<string, number>;
  /** First seen finished with no result line yet. */
  overAt?: number;
}

export interface KeptEvents {
  at: number;
  seen: Array<[string, Seen]>;
}

const fixture = (m: Match) => `${m.homeTeam.shortName} vs ${m.awayTeam.shortName}`;

function scoreLine(m: Match): string {
  return [m.homeTeam, m.awayTeam]
    .map((t) => {
      const score = formatTeamScore(inningsFor(m, t), m.format === 'TEST');
      return score ? `${t.shortName} ${score}` : null;
    })
    .filter(Boolean)
    .join(' · ');
}

/** The events on one match since `was`, and what to remember. A match met for the first time is only learned. */
function look(m: Match, was: Seen | undefined, now: number): { seen: Seen; events: LiveEvent[] } {
  const events: LiveEvent[] = [];
  const say = (trigger: LiveEvent['trigger'], key: string, title: string, body: string) => {
    if (was) events.push({ key, trigger, matchId: m.id, title, body, href: `/matches/${m.id}`, at: now });
  };
  const live = m.status === 'LIVE';
  const perOver = m.ballsPerOver || DEFAULT_BALLS_PER_OVER;
  const seen: Seen = { status: m.status, innings: { ...was?.innings }, tight: null, stop: null, stops: { ...was?.stops } };

  if (was?.status === 'UPCOMING' && live) say('MATCH_START', `start:${m.id}`, `${fixture(m)} is live`, m.series.name);

  for (const inn of m.scorecard?.innings ?? []) {
    if (inn.notStarted) continue;
    const slot = `${inn.teamId}:${inn.inningsNumber ?? 1}`;
    const down = Math.min(inn.wickets, 10);
    const mark = MARKS.find((n) => inn.runs >= n) ?? 0;
    const before = seen.innings[slot] ?? (down <= FRESH_INNINGS_WICKETS ? [0, 0] : null);
    if (before && live) {
      if (down > before[0]) say('WICKET', `wkt:${m.id}:${slot}:${down}`, `Wicket — ${inn.teamShortName} ${inn.runs}/${down}`, `${fixture(m)} · ${inn.overs} ov`);
      if (mark > before[1]) say('TEAM_MILESTONE', `team:${m.id}:${slot}:${mark}`, `${inn.teamShortName} reach ${mark}`, `${inn.runs}/${inn.wickets} in ${inn.overs} ov · ${fixture(m)}`);
    }
    seen.innings[slot] = [Math.max(before?.[0] ?? 0, down), Math.max(before?.[1] ?? 0, mark)];
  }

  if (live) {
    const eq = liveEquation(m);
    if (eq?.rrr != null && eq.crr != null) {
      seen.tight = isChaseTight(eq);
      if (seen.tight && was?.tight === false) {
        say('CLOSE_CHASE', `chase:${m.id}:${eq.ballsBowled}`, `${eq.battingTeam.shortName} need ${eq.need} from ${eq.ballsLeft}`, `Required ${eq.rrr.toFixed(2)} vs current ${eq.crr.toFixed(2)} · ${fixture(m)}`);
      }
    }

    const state = matchStateOf(m);
    if (STOPPAGES.has(state.family)) {
      seen.stop = state.key;
      const stop = `stop:${m.id}:${state.key}:${m.day ?? 1}`;
      const balls = (m.scorecard?.innings ?? []).reduce((n, i) => n + ballsFrom(i.overs, perOver), 0);
      // Rain can stop play twice in a day; breaks are announced once. The label drops out for a while when
      // the last ball lands late, so a new delay is one with an over bowled since.
      const repeats = (state.family === 'weather' || state.family === 'hold') && !(m.note && isStartDelay(m.note));
      const last = seen.stops[stop];
      const anew = last === undefined || (repeats && balls - last >= perOver);
      if (state.key !== was?.stop && anew) say('STOPPAGE', repeats ? `${stop}:b${balls}` : stop, `${state.label} — ${fixture(m)}`, scoreLine(m) || m.series.name);
      if (anew) seen.stops[stop] = balls;
    }
  }

  if (was && was.status !== 'COMPLETED' && m.status === 'COMPLETED') {
    const overAt = was.overAt ?? now;
    if (!m.result && now - overAt < RESULT_WAIT_MS) return { seen: { ...seen, status: was.status, overAt }, events };
    say('RESULT', `result:${m.id}`, m.result ?? `${fixture(m)} has finished`, scoreLine(m) || fixture(m));
  }
  return { seen, events };
}

/** The list's events, newest last, and the memory behind them in a form that outlives the object looking. */
export class EventBoard {
  private seen = new Map<string, Seen>();
  /** When each match that is out of the list left it: one can drop out of an answer and come back. */
  private readonly away = new Map<string, number>();
  private at = 0;
  private kept = { text: '', at: 0 };
  private recent: LiveEvent[] = [];

  look(list: Record<string, Match>, now: number): LiveEvent[] {
    if (now - this.at > GAP_MS) this.seen.clear();
    this.at = now;
    const next = new Map<string, Seen>();
    const found: LiveEvent[] = [];
    for (const m of Object.values(list)) {
      const { seen, events } = look(m, this.seen.get(m.id), now);
      next.set(m.id, seen);
      const said = new Set(this.recent.map((e) => e.key));
      found.push(...events.filter((e) => !said.has(e.key)));
    }
    for (const id of this.away.keys()) if (next.has(id) || !this.seen.has(id)) this.away.delete(id);
    for (const [id, seen] of this.seen) {
      if (next.has(id)) continue;
      const left = this.away.get(id) ?? now;
      if (now - left > GAP_MS) continue;
      this.away.set(id, left);
      next.set(id, seen);
    }
    this.seen = next;
    // Only dropped as others arrive: an event ageing out is no news to send.
    if (found.length) this.recent = [...this.recent.filter((e) => now - e.at < KEEP_MS), ...found].slice(-MAX_KEPT);
    return this.recent;
  }

  restore(kept: KeptEvents | undefined): void {
    if (!kept || this.at) return;
    this.at = kept.at;
    this.seen = new Map(kept.seen);
    this.kept = { text: JSON.stringify(kept.seen), at: kept.at };
  }

  /** What to store, or null while the stored copy will do. */
  toKeep(): KeptEvents | null {
    const seen = [...this.seen];
    const text = JSON.stringify(seen);
    if (text === this.kept.text && (!seen.length || this.at - this.kept.at < KEEP_EVERY_MS)) return null;
    this.kept = { text, at: this.at };
    return { at: this.at, seen };
  }
}

/** Sixes, fours and batters' 50s and 100s on a feed page, each dated by its own ball, newest first. */
export function feedEvents(m: Match, rows: ApiFeedRow[]): LiveEvent[] {
  const { balls, events } = feedFromRows(rows.filter((r) => r.type === 'b' || r.type === 'pm'));
  const base = { matchId: m.id, href: `/matches/${m.id}` };
  const out: LiveEvent[] = [];
  for (const b of balls) {
    if (b.batRuns !== 6 && b.batRuns !== 4) continue;
    const six = b.batRuns === 6;
    const who = b.text ? ` · ${b.text.split('—')[0].trim()}` : '';
    out.push({ ...base, key: `${six ? 'six' : 'four'}:${m.id}:${b.id}`, trigger: six ? 'SIX' : 'FOUR', title: `${six ? 'Six' : 'Four'} — ${fixture(m)}`, body: `${b.over}.${b.ball}${who}`, at: Number(b.id) });
  }
  for (const e of events) {
    // "R Ram Arvindh — Scored 50 in 28 Balls".
    const runs = Number(/scored\s+(\d+)\s+in\s+\d+\s+balls/i.exec(e.text ?? '')?.[1]);
    if (runs !== 50 && runs !== 100) continue;
    const player = (e.text ?? '').split('—')[0].trim();
    // Push's own key where the player is known, so the two don't both show.
    const key = e.playerId ? `ms:${m.id}:${e.playerId}:${e.inning ?? 0}:${runs}` : `ms:${m.id}:${e.id}`;
    out.push({ ...base, key, trigger: runs === 50 ? 'FIFTY' : 'HUNDRED', title: `${player} reaches ${runs}`, body: fixture(m), player, playerId: e.playerId ?? null, at: Number(e.id) });
  }
  return out.sort((a, b) => b.at - a.at);
}
