'use client';

import type { Match, MatchEvent } from '@/types';
import type { PulseBall } from './pulse';
import { createPersisted, isRecord, newId } from './persisted';
import { isChaseTight, liveEquation } from './telemetry';
import { formatTeamScore, inningsFor } from './innings';
import { isStartDelay } from './api/notes';
import { matchStateOf } from './matchState';
import { DEFAULT_BALLS_PER_OVER, ballsFrom } from './overs';
import type { NotificationKind } from './notifications';

// ---------------------------------------------------------------- Model

export type TriggerKind =
  | 'MATCH_START'
  | 'WICKET'
  | 'SIX'
  | 'FOUR'
  | 'FIFTY'
  | 'HUNDRED'
  | 'TEAM_MILESTONE'
  | 'CLOSE_CHASE'
  | 'STOPPAGE'
  | 'RESULT'
  | 'TOURNAMENT_MILESTONE';

export type ScopeKind = 'ANY' | 'FOLLOWED' | 'TEAM' | 'SERIES' | 'MATCH' | 'PLAYER';

export interface ScopePick {
  id: string;
  name: string;
}

export interface AutomationScope {
  kind: ScopeKind;
  /** The teams, series, matches or players picked; any of them fires the alert. */
  picks?: ScopePick[];
}

export const MAX_PICKS = 10;


export interface AutomationAction {
  inApp: boolean;
  system: boolean;
}

export interface Automation {
  id: string;
  /** One or more moments; any of them fires the alert. */
  triggers: TriggerKind[];
  scope: AutomationScope;
  action: AutomationAction;
  enabled: boolean;
  createdAt: number;
  fired: number;
  lastFiredAt: number | null;
}

export interface TriggerSpec {
  kind: TriggerKind;
  label: string;
  /** "Wicket" — for a card that names several moments at once. */
  short: string;
  /** "a wicket falls" — completes "When …". */
  phrase: string;
  /** Needs the ball feed rather than the match list. */
  feed: boolean;
  scopes: ScopeKind[];
  notification: NotificationKind;
  available: boolean;
}

const MATCH_SCOPES: ScopeKind[] = ['ANY', 'FOLLOWED', 'TEAM', 'SERIES', 'MATCH'];

export const TRIGGERS: TriggerSpec[] = [
  { kind: 'MATCH_START', label: 'Match starts', short: 'Match start', phrase: 'a match starts', feed: false, scopes: ['ANY', 'FOLLOWED', 'TEAM', 'SERIES'], notification: 'live', available: true },
  { kind: 'WICKET', label: 'Wicket falls', short: 'Wicket', phrase: 'a wicket falls', feed: false, scopes: MATCH_SCOPES, notification: 'moment', available: true },
  { kind: 'SIX', label: 'Six', short: 'Six', phrase: 'a six is hit', feed: true, scopes: MATCH_SCOPES, notification: 'moment', available: true },
  { kind: 'FOUR', label: 'Four', short: 'Four', phrase: 'a four is hit', feed: true, scopes: MATCH_SCOPES, notification: 'moment', available: true },
  { kind: 'FIFTY', label: 'Player scores 50', short: 'Fifty', phrase: 'a batter reaches 50', feed: true, scopes: [...MATCH_SCOPES, 'PLAYER'], notification: 'moment', available: true },
  { kind: 'HUNDRED', label: 'Player scores 100', short: 'Century', phrase: 'a batter reaches 100', feed: true, scopes: [...MATCH_SCOPES, 'PLAYER'], notification: 'moment', available: true },
  { kind: 'TEAM_MILESTONE', label: 'Team 50 / 100', short: 'Team 50/100', phrase: 'a team reaches 50 or 100', feed: false, scopes: MATCH_SCOPES, notification: 'moment', available: true },
  { kind: 'CLOSE_CHASE', label: 'Close chase', short: 'Close chase', phrase: 'the required rate passes the current rate', feed: false, scopes: MATCH_SCOPES, notification: 'alert', available: true },
  { kind: 'STOPPAGE', label: 'Play stops', short: 'Play stops', phrase: 'play stops for rain, bad light or a break', feed: false, scopes: MATCH_SCOPES, notification: 'alert', available: true },
  { kind: 'RESULT', label: 'Match finishes', short: 'Result', phrase: 'a match finishes', feed: false, scopes: MATCH_SCOPES, notification: 'result', available: true },
  { kind: 'TOURNAMENT_MILESTONE', label: 'Tournament milestone', short: 'Milestone', phrase: 'a player reaches 1,000 tournament runs', feed: false, scopes: ['SERIES', 'PLAYER'], notification: 'moment', available: false },
];

export const triggerSpec = (kind: TriggerKind): TriggerSpec =>
  TRIGGERS.find((t) => t.kind === kind) as TriggerSpec;

/** "a wicket falls, a six is hit or a match finishes" */
function joinPhrases(parts: string[]): string {
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
}

const NAMED = 3;
const picksOf = (scope: AutomationScope) => scope.picks ?? [];

/** "Pakistan’s, India’s or England’s", then "Pakistan’s, India’s or 3 other teams’" past three. */
function anyOf(scope: AutomationScope, one: string, others: string, mark = (n: string) => n): string {
  const names = picksOf(scope).map((p) => p.name);
  if (!names.length) return mark(one);
  if (names.length <= NAMED) return joinPhrases(names.map(mark));
  const rest = names.length - (NAMED - 1);
  return joinPhrases([...names.slice(0, NAMED - 1).map(mark), `${rest} ${others}`]);
}

const possessive = (n: string) => `${n}’s`;

export function scopePhrase(scope: AutomationScope): string {
  switch (scope.kind) {
    case 'ANY':
      return 'in any match';
    case 'FOLLOWED':
      return 'in teams and series I follow';
    case 'TEAM':
      return `in ${anyOf(scope, 'this team', 'other teams’', possessive)} matches`;
    case 'SERIES':
      return `in ${anyOf(scope, 'this series', 'other series')}`;
    case 'MATCH':
      return `in ${anyOf(scope, 'this match', 'other matches')}`;
    case 'PLAYER':
      return `for ${anyOf(scope, 'this player', 'other players')}`;
  }
}

export function describeAutomation(a: Pick<Automation, 'triggers' | 'scope'>): string {
  if (a.scope.kind === 'PLAYER') {
    const marks = a.triggers.filter((t) => t === 'FIFTY' || t === 'HUNDRED').map((t) => (t === 'FIFTY' ? '50' : '100'));
    const verb = picksOf(a.scope).length > NAMED ? 'reach' : 'reaches';
    return `When ${anyOf(a.scope, 'this player', 'other players')} ${verb} ${joinPhrases(marks)}`;
  }
  return `When ${joinPhrases(a.triggers.map((t) => triggerSpec(t).phrase))} ${scopePhrase(a.scope)}`;
}

/** Every moment the simple creator offers under this scope. */
export function triggersForScope(kind: ScopeKind): TriggerKind[] {
  return TRIGGERS.filter((t) => t.available && t.scopes.includes(kind)).map((t) => t.kind);
}

/** "Wicket + Fifty + Century", or "All match events" once nothing is left out. */
export function summarizeTriggers(a: Pick<Automation, 'triggers' | 'scope'>): string {
  const all = triggersForScope(a.scope.kind);
  if (all.length > 2 && all.every((t) => a.triggers.includes(t))) return 'All match events';
  const names = TRIGGERS.filter((t) => a.triggers.includes(t.kind)).map((t) => t.short);
  return names.length > 3 ? `${names.slice(0, 2).join(' + ')} + ${names.length - 2} more` : names.join(' + ');
}

export function scopeLabel(scope: AutomationScope): string {
  switch (scope.kind) {
    case 'ANY':
      return 'Any match';
    case 'FOLLOWED':
      return 'What I follow';
    default: {
      const names = picksOf(scope).map((p) => p.name);
      if (!names.length) return 'Unnamed';
      return names.length > NAMED ? `${names.slice(0, 2).join(', ')} + ${names.length - 2} more` : names.join(', ');
    }
  }
}

/** True when an alert under `outer` fires for everything `inner` picks. */
export const coversScope = (outer: AutomationScope, inner: AutomationScope) =>
  outer.kind === inner.kind && picksOf(inner).every((p) => picksOf(outer).some((q) => q.id === p.id));

export const sameScope = (a: AutomationScope, b: AutomationScope) =>
  coversScope(a, b) && coversScope(b, a);

const VALID_TRIGGERS = new Set(TRIGGERS.map((t) => t.kind));
const SCOPE_KINDS = new Set<ScopeKind>(['ANY', 'FOLLOWED', 'TEAM', 'SERIES', 'MATCH', 'PLAYER']);

function parseScope(raw: unknown): AutomationScope | null {
  if (!isRecord(raw) || !SCOPE_KINDS.has(raw.kind as ScopeKind)) return null;
  const scope: AutomationScope = { kind: raw.kind as ScopeKind };
  // Alerts saved before an alert could pick several held one `id` and `name`.
  const listed = Array.isArray(raw.picks) ? raw.picks : [raw];
  const picks = new Map<string, ScopePick>();
  for (const p of listed) {
    if (!isRecord(p)) continue;
    const name = typeof p.name === 'string' ? p.name : typeof p.id === 'string' ? p.id : '';
    const id = typeof p.id === 'string' ? p.id : name;
    if (id && !picks.has(id)) picks.set(id, { id, name });
  }
  if (picks.size) scope.picks = [...picks.values()].slice(0, MAX_PICKS);
  return scope;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Alerts saved before an alert could hold several moments carry a single `trigger`.
export function parseAutomations(raw: unknown): Automation[] | null {
  if (!Array.isArray(raw)) return null;
  const out: Automation[] = [];
  for (const a of raw) {
    if (!isRecord(a) || typeof a.id !== 'string') continue;
    const listed = Array.isArray(a.triggers) ? a.triggers : [a.trigger];
    const triggers = [...new Set(listed)].filter((t): t is TriggerKind => VALID_TRIGGERS.has(t as TriggerKind));
    const scope = parseScope(a.scope);
    if (!triggers.length || !scope) continue;
    const action = isRecord(a.action) ? a.action : {};
    out.push({
      id: a.id,
      triggers,
      scope,
      action: { inApp: action.inApp !== false, system: action.system === true },
      enabled: a.enabled !== false,
      createdAt: count(a.createdAt),
      fired: count(a.fired),
      lastFiredAt: typeof a.lastFiredAt === 'number' ? a.lastFiredAt : null,
    });
  }
  return out;
}

export const automationsStore = createPersisted<Automation[]>('pc.automations', [], parseAutomations);

export const useAutomations = automationsStore.use;

export function addAutomation(input: Pick<Automation, 'triggers' | 'scope' | 'action'>): Automation {
  const item: Automation = {
    ...input,
    id: newId(),
    enabled: true,
    createdAt: Date.now(),
    fired: 0,
    lastFiredAt: null,
  };
  automationsStore.set((prev) => [item, ...prev]);
  return item;
}

export const updateAutomation = (id: string, patch: Partial<Automation>) =>
  automationsStore.set((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));

export const removeAutomation = (id: string) =>
  automationsStore.set((prev) => prev.filter((a) => a.id !== id));

export function recordFire(id: string) {
  automationsStore.set((prev) =>
    prev.map((a) => (a.id === id ? { ...a, fired: a.fired + 1, lastFiredAt: Date.now() } : a))
  );
}

// ---------------------------------------------------------------- Evaluation

export interface ScopeContext {
  followedTeams: Set<string>;
  followedSeries: Set<string>;
}

export function matchInScope(scope: AutomationScope, m: Match, ctx: ScopeContext): boolean {
  switch (scope.kind) {
    case 'ANY':
    case 'PLAYER':
      return true;
    case 'FOLLOWED':
      return (
        ctx.followedTeams.has(m.homeTeam.id) ||
        ctx.followedTeams.has(m.awayTeam.id) ||
        ctx.followedSeries.has(m.series.id)
      );
    case 'TEAM':
      return picksOf(scope).some((p) => p.id === m.homeTeam.id || p.id === m.awayTeam.id);
    case 'SERIES':
      return picksOf(scope).some((p) => p.id === m.series.id);
    case 'MATCH':
      return picksOf(scope).some((p) => p.id === m.id);
  }
}

/** A player alert fires for any of its players; every other alert for whoever scored. */
export const playerInScope = (scope: AutomationScope, who: { player?: string; playerId?: string | null }) =>
  scope.kind !== 'PLAYER' ||
  // An alert saved before ids were kept holds the name as its id.
  picksOf(scope).some((p) => (who.playerId && p.id !== p.name ? p.id === who.playerId : surnameMatches(p.name, who.player)));

export interface Firing {
  key: string;
  trigger: TriggerKind;
  matchId: string;
  title: string;
  body: string;
  href: string;
  /** Whose moment it is, on a milestone. */
  player?: string;
  playerId?: string | null;
}

const fixture = (m: Match) => `${m.homeTeam.shortName} vs ${m.awayTeam.shortName}`;

function scoreLine(m: Match): string {
  const multi = m.format === 'TEST';
  return [m.homeTeam, m.awayTeam]
    .map((t) => {
      const s = formatTeamScore(inningsFor(m, t), multi);
      return s ? `${t.shortName} ${s}` : null;
    })
    .filter(Boolean)
    .join(' · ');
}

/** Balls bowled in a match when each delay it has had was last announced. */
export type StoppedAt = Map<string, number>;

/** Read back from the events already announced, so a reload or another tab doesn't repeat one. */
export function stoppedAt(announced: string[]): StoppedAt {
  const out: StoppedAt = new Map();
  for (const key of announced) {
    const [, stop, balls] = /(stop:.+):b(\d+)$/.exec(key) ?? [];
    if (stop) out.set(stop, Math.max(Number(balls), out.get(stop) ?? 0));
  }
  return out;
}

// The higher first: passing both between two looks is one alert. Keys match the Worker's (worker/src/push/detect.ts).
const TEAM_MARKS = [100, 50];

/** Events visible from two consecutive match-list snapshots. */
export function listFirings(prev: Match[], next: Match[], stopped: StoppedAt = new Map()): Firing[] {
  const before = new Map(prev.map((m) => [m.id, m]));
  const out: Firing[] = [];

  for (const m of next) {
    const was = before.get(m.id);
    if (!was) continue;
    const href = `/matches/${m.id}`;

    if (was.status === 'UPCOMING' && m.status === 'LIVE') {
      out.push({ key: `start:${m.id}`, trigger: 'MATCH_START', matchId: m.id, href, title: `${fixture(m)} is live`, body: m.series.name });
    }

    if (was.status !== 'COMPLETED' && m.status === 'COMPLETED') {
      out.push({ key: `result:${m.id}`, trigger: 'RESULT', matchId: m.id, href, title: m.result ?? `${fixture(m)} has finished`, body: scoreLine(m) || fixture(m) });
    }

    if (m.status === 'LIVE') {
      const now = (m.scorecard?.innings ?? []).find((i) => i.phase === 'CURRENT');
      const then = now && (was.scorecard?.innings ?? []).find(
        (i) => i.teamId === now.teamId && i.inningsNumber === now.inningsNumber
      );
      if (now && then && now.wickets > then.wickets && now.wickets <= 10) {
        out.push({
          key: `wkt:${m.id}:${now.teamId}:${now.inningsNumber}:${now.wickets}`,
          trigger: 'WICKET',
          matchId: m.id,
          href,
          title: `Wicket — ${now.teamShortName} ${now.runs}/${now.wickets}`,
          body: `${fixture(m)} · ${now.overs} ov`,
        });
      }

      const mark = now && then ? TEAM_MARKS.find((n) => then.runs < n && now.runs >= n) : undefined;
      if (now && mark) {
        out.push({
          key: `team:${m.id}:${now.teamId}:${now.inningsNumber}:${mark}`,
          trigger: 'TEAM_MILESTONE',
          matchId: m.id,
          href,
          title: `${now.teamShortName} reach ${mark}`,
          body: `${now.runs}/${now.wickets} in ${now.overs} ov · ${fixture(m)}`,
        });
      }

      const eqNow = liveEquation(m);
      const eqThen = liveEquation(was);
      if (
        isChaseTight(eqNow) &&
        eqThen?.rrr != null && eqThen.crr != null && eqThen.rrr <= eqThen.crr
      ) {
        out.push({
          key: `chase:${m.id}:${eqNow.ballsBowled}`,
          trigger: 'CLOSE_CHASE',
          matchId: m.id,
          href,
          title: `${eqNow.battingTeam.shortName} need ${eqNow.need} from ${eqNow.ballsLeft}`,
          body: `Required ${eqNow.rrr.toFixed(2)} vs current ${eqNow.crr.toFixed(2)} · ${fixture(m)}`,
        });
      }

      const stateNow = matchStateOf(m);
      const stateThen = matchStateOf(was);
      const stoppage = ['interval', 'transition', 'dormant', 'weather', 'hold'];
      const perOver = m.ballsPerOver || DEFAULT_BALLS_PER_OVER;
      const balls = (m.scorecard?.innings ?? []).reduce((n, i) => n + ballsFrom(i.overs, perOver), 0);
      const stop = `stop:${m.id}:${stateNow.key}:${m.day ?? 1}`;
      // Rain can stop play twice in a day; breaks are announced once. The label drops out for a while when
      // the last ball lands late, so a new delay is one with an over bowled since.
      const repeats = (stateNow.family === 'weather' || stateNow.family === 'hold') && !(m.note && isStartDelay(m.note));
      const anew = balls - (stopped.get(stop) ?? -perOver) >= perOver;
      if (stoppage.includes(stateNow.family) && stateNow.key !== stateThen.key && (!repeats || anew)) {
        out.push({
          key: repeats ? `${stop}:b${balls}` : stop,
          trigger: 'STOPPAGE',
          matchId: m.id,
          href,
          title: `${stateNow.label} — ${fixture(m)}`,
          body: scoreLine(m) || m.series.name,
        });
      }
    }
  }

  return out;
}

/** Events visible in newly arrived deliveries and feed rows for one match. */
export function feedFirings(
  m: Match,
  balls: Array<PulseBall & { text?: string }>,
  events: MatchEvent[],
  seenBalls: Set<string>,
  seenEvents: Set<string>
): Firing[] {
  const out: Firing[] = [];
  const href = `/matches/${m.id}`;

  for (const b of balls) {
    if (seenBalls.has(b.id)) continue;
    seenBalls.add(b.id);
    if (b.batRuns !== 6 && b.batRuns !== 4) continue;
    const six = b.batRuns === 6;
    out.push({
      key: `${six ? 'six' : 'four'}:${m.id}:${b.id}`,
      trigger: six ? 'SIX' : 'FOUR',
      matchId: m.id,
      href,
      title: `${six ? 'Six' : 'Four'} — ${fixture(m)}`,
      body: `${b.over}.${b.ball}${b.text ? ` · ${b.text.split('—')[0].trim()}` : ''}`,
    });
  }

  for (const e of events) {
    if (seenEvents.has(e.id)) continue;
    seenEvents.add(e.id);
    if (e.kind !== 'MILESTONE' || !e.text) continue;
    // The upstream writes "R Ram Arvindh — Scored 50 in 28 Balls"; team milestones say "overs".
    const m100 = /scored\s+(\d+)\s+in\s+\d+\s+balls/i.exec(e.text);
    if (!m100) continue;
    const runs = Number(m100[1]);
    const trigger: TriggerKind | null = runs === 50 ? 'FIFTY' : runs === 100 ? 'HUNDRED' : null;
    if (!trigger) continue;
    const player = e.text.split('—')[0].trim();
    out.push({
      key: `ms:${m.id}:${e.id}`,
      trigger,
      matchId: m.id,
      href,
      player,
      playerId: e.playerId,
      title: `${player} reaches ${runs}`,
      body: fixture(m),
    });
  }

  return out;
}

/** For alerts saved before player ids were kept: the surname is all the two spellings share for sure. */
function surnameMatches(ruleName: string | undefined, feedName: string | undefined): boolean {
  if (!ruleName || !feedName) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  const surname = norm(ruleName).at(-1);
  return Boolean(surname) && norm(feedName).includes(surname!);
}
