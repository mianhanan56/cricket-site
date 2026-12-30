'use client';

import type { Match, TriggerKind } from '@/types';
import { createPersisted, isRecord, newId } from './persisted';
import type { NotificationKind } from './notifications';

export type { TriggerKind };

// ---------------------------------------------------------------- Model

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
// What happened is the Worker's to say (worker/src/match/events.ts); whom it concerns is decided here.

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

/** For alerts saved before player ids were kept: the surname is all the two spellings share for sure. */
function surnameMatches(ruleName: string | undefined, feedName: string | undefined): boolean {
  if (!ruleName || !feedName) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  const surname = norm(ruleName).at(-1);
  return Boolean(surname) && norm(feedName).includes(surname!);
}
