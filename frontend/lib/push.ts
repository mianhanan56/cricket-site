'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { LiveEvent, Match } from '@/types';
import type { Automation, AutomationScope, TriggerKind } from './automations';
import { followRules, type FollowAlerts } from './followAlerts';
import type { Follows } from './follows';
import { systemPermission, type SystemPermission } from './notifications';
import { createPersisted, isRecord } from './persisted';
import { withTimeout } from './timeout';

// Alerts with the site closed. The Worker (worker/src/push) holds this browser's push address with
// the moments wanted and where, from the follows and the alerts with browser notifications on, and
// nothing else; it holds them only while the reader has this switched on.

/** The moments the Worker can send, by its names for them; the others need a ball feed and an open tab. */
const PUSH_MOMENTS: Partial<Record<TriggerKind, string>> = {
  MATCH_START: 'start',
  WICKET: 'wicket',
  RESULT: 'result',
  TEAM_MILESTONE: 'team',
  FIFTY: 'fifty',
  HUNDRED: 'hundred',
};
const MOMENT_ORDER = Object.values(PUSH_MOMENTS) as string[];

/** Moments by where: "*" any match, "t:" a team, "s:" a series, "m:" a match, "p:" a player. */
export type PushWants = Record<string, string[]>;

function scopeKeys(scope: AutomationScope, follows: Follows): string[] {
  const picks = (prefix: string) =>
    // A player alert saved before ids were kept holds the name as its id.
    (scope.picks ?? []).filter((p) => scope.kind !== 'PLAYER' || p.id !== p.name).map((p) => `${prefix}:${p.id}`);
  switch (scope.kind) {
    case 'ANY':
      return ['*'];
    case 'FOLLOWED':
      return [...follows.teams.map((t) => `t:${t.id}`), ...follows.series.map((x) => `s:${x.id}`)];
    case 'TEAM':
      return picks('t');
    case 'SERIES':
      return picks('s');
    case 'MATCH':
      return picks('m');
    case 'PLAYER':
      return picks('p');
  }
}

/** What the Worker is asked to hold for this browser, or null for nothing at all. It decides what it keeps. */
export function pushWants(on: boolean, follows: Follows, prefs: FollowAlerts, automations: Automation[]): PushWants | null {
  if (!on) return null;
  const rules = [...followRules(follows, prefs), ...automations.filter((a) => a.enabled && a.action.system)];
  const wants = new Map<string, Set<string>>();
  for (const rule of rules) {
    const moments = rule.triggers.map((t) => PUSH_MOMENTS[t]).filter((m): m is string => Boolean(m));
    if (!moments.length) continue;
    for (const key of scopeKeys(rule.scope, follows)) {
      const held = wants.get(key) ?? new Set<string>();
      moments.forEach((m) => held.add(m));
      wants.set(key, held);
    }
  }
  // Any match covers every other key for its moments: left out, the sign-up stays small.
  const any = wants.get('*');
  const out: PushWants = {};
  for (const [key, held] of wants) {
    const moments = MOMENT_ORDER.filter((m) => held.has(m) && (key === '*' || !any?.has(m)));
    if (moments.length) out[key] = moments;
  }
  return Object.keys(out).length ? out : null;
}

/** The order wants were made in decides which are kept when there are too many, but is no change by itself. */
const sameWants = (a: PushWants, b: PushWants) => {
  const flat = (w: PushWants) => JSON.stringify(Object.entries(w).map(([k, m]) => [k, [...m].sort()]).sort(([x], [y]) => (x < y ? -1 : 1)));
  return flat(a) === flat(b);
};

interface PushRecord {
  /** The reader's switch. */
  on: boolean;
  /** What was last asked of the Worker, what it kept of that (`wants`), and for which address. */
  sent: { endpoint: string; asked: PushWants; wants: PushWants } | null;
  at: number;
  /** Addresses given up that the Worker hasn't confirmed deleting. */
  drop: string[];
}

const EMPTY: PushRecord = { on: false, sent: null, at: 0, drop: [] };
const MAX_DROPS = 5;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function readSent(raw: unknown): PushRecord['sent'] {
  if (!isRecord(raw) || typeof raw.endpoint !== 'string') return null;
  const wants = readWants(raw.wants);
  // Records from before the Worker said what it kept have no `asked`.
  return wants && { endpoint: raw.endpoint, asked: readWants(raw.asked) ?? wants, wants };
}

/** Null for anything else, such as what was stored before wants were kept by key. */
function readWants(raw: unknown): PushWants | null {
  if (!isRecord(raw) || Array.isArray(raw.teams)) return null;
  const out: PushWants = {};
  for (const [key, moments] of Object.entries(raw)) {
    const known = strings(moments).filter((m) => MOMENT_ORDER.includes(m));
    if (known.length) out[key] = known;
  }
  return out;
}

export const pushStore = createPersisted<PushRecord>('pc.push', EMPTY, (raw) =>
  isRecord(raw)
    ? { on: raw.on === true, sent: readSent(raw.sent), at: typeof raw.at === 'number' ? raw.at : 0, drop: strings(raw.drop) }
    : null
);

/**
 * True when the Worker is sending this event, so an open tab need not raise it as well. Judged by
 * what the Worker kept, not by the alerts: those can be ahead of it, or more than it takes.
 */
export function pushSends({ sent }: Pick<PushRecord, 'sent'>, firing: Pick<LiveEvent, 'trigger' | 'playerId'>, m: Match): boolean {
  const moment = PUSH_MOMENTS[firing.trigger];
  if (!sent || !moment) return false;
  const keys = ['*', `t:${m.homeTeam.id}`, `t:${m.awayTeam.id}`, `s:${m.series.id}`, `m:${m.id}`];
  if (firing.playerId) keys.push(`p:${firing.playerId}`);
  return keys.some((k) => sent.wants[k]?.includes(moment));
}

// ---------------------------------------------------------------- The Worker

const API = '/api/worker/push';
const TIMEOUT_MS = 15_000;
const READY_MS = 10_000;
// A first visit saves the whole app before its service worker runs: about a minute on slow 3G.
const INSTALL_MS = 120_000;
const STEP_MS = 1_000;
// Sent again this often even if nothing changed, in case the Worker dropped a quiet address.
const RENEW_MS = 24 * 60 * 60_000;

type PushFault = 'full' | 'failed';
class PushError extends Error {
  constructor(readonly fault: PushFault) {
    super(fault);
  }
}

let keyRead: Promise<string | null> | null = null;

/** The Worker's public key, or null where push alerts aren't set up. An outage is not remembered. */
function serverKey(): Promise<string | null> {
  keyRead ??= (async () => {
    const res = await fetch(`${API}/key`, { signal: withTimeout(TIMEOUT_MS) });
    if (res.status === 503 || res.status === 404) return null;
    if (!res.ok) throw new PushError('failed');
    const body = (await res.json()) as { key?: unknown };
    return typeof body.key === 'string' ? body.key : null;
  })().catch((err) => {
    keyRead = null;
    throw err;
  });
  return keyRead;
}

const post = (path: string, body: object) =>
  fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // Outlives the page being closed. Only then: Chrome was seen to hold such requests back for good.
    keepalive: typeof document !== 'undefined' && document.visibilityState === 'hidden',
    signal: withTimeout(TIMEOUT_MS),
  });

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  const bin = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function sameKey(held: ArrayBuffer | null | undefined, key: string): boolean {
  if (!held) return false;
  const a = new Uint8Array(held);
  const b = keyBytes(key);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Registered once the page has loaded, then installing until it is ready. */
const workerComing = async () =>
  document.readyState !== 'complete' || Boolean((await navigator.serviceWorker.getRegistration())?.installing);

/** The page's service worker once it is running (none under `next dev`), or null when a newer turn is waiting to run. */
async function workerReady(wants: PushWants): Promise<ServiceWorkerRegistration | null> {
  let quiet = 0;
  for (let waited = 0; waited < INSTALL_MS && quiet < READY_MS; waited += STEP_MS) {
    const step = new Promise<null>((resolve) => setTimeout(resolve, STEP_MS, null));
    const ready = await Promise.race([navigator.serviceWorker.ready, step]);
    if (ready) return ready;
    if (wants !== latest) return null;
    quiet = (await workerComing()) ? 0 : quiet + STEP_MS;
  }
  throw new PushError('failed');
}

/** Ends the browser's subscription and has the Worker forget the address, now or on a later visit. */
async function giveUp(sub: PushSubscription | null): Promise<void> {
  const { sent } = pushStore.get();
  const gone = [sub?.endpoint, sent?.endpoint].filter((e): e is string => Boolean(e));
  pushStore.set((prev) => ({ ...prev, sent: null, at: 0, drop: [...new Set([...prev.drop, ...gone])].slice(-MAX_DROPS) }));
  const told = clearDrops();
  await sub?.unsubscribe();
  await told;
}

/** True once the Worker holds none of the addresses given up. */
async function clearDrops(): Promise<boolean> {
  await Promise.all(
    pushStore.get().drop.map(async (endpoint) => {
      const res = await post('unsubscribe', { endpoint }).catch(() => null);
      // 400: not an address the Worker would hold.
      if (res?.ok || res?.status === 400) pushStore.set((prev) => ({ ...prev, drop: prev.drop.filter((e) => e !== endpoint) }));
    })
  );
  return !pushStore.get().drop.length;
}

async function subscription(manager: PushManager): Promise<PushSubscription> {
  const held = await manager.getSubscription();
  let key = await serverKey();
  if (key && held && !sameKey(held.options.applicationServerKey, key)) {
    // One of the two keys is out of date. In a tab left open, it may be the one read here.
    keyRead = null;
    key = await serverKey();
  }
  if (!key) throw new PushError('failed');
  if (held && sameKey(held.options.applicationServerKey, key)) return held;
  if (held) await giveUp(held);
  return manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
}

/** False when the Worker has the sign-up but still holds an address given up. */
async function register(wants: PushWants): Promise<boolean> {
  const reg = await workerReady(wants);
  if (!reg) return true;
  const { pushManager } = reg;

  for (const lastTry of [false, true]) {
    const sub = await subscription(pushManager);
    const { endpoint } = sub;
    const { sent, at } = pushStore.get();
    const same = sent?.endpoint === endpoint && sameWants(sent.asked, wants);
    if (same && Date.now() - at < RENEW_MS) return clearDrops();

    const res = await post('subscribe', { ...sub.toJSON(), wants });
    if (res.ok) {
      const kept = readWants(await res.json().catch(() => null)) ?? wants;
      pushStore.set((prev) => {
        // The browser can swap its address without the service worker managing to pass it on.
        const drop = [...prev.drop, ...(prev.sent ? [prev.sent.endpoint] : [])].filter((e) => e !== endpoint);
        return { ...prev, sent: { endpoint, asked: wants, wants: kept }, at: Date.now(), drop: [...new Set(drop)].slice(-MAX_DROPS) };
      });
      return clearDrops();
    }
    if (res.status === 409) {
      await giveUp(sub);
      throw new PushError('full');
    }
    // 410: the push service no longer knows this address. A new one is worth one try.
    if (res.status !== 410 || lastTry) throw new PushError('failed');
    await giveUp(sub);
    keyRead = null;
  }
  return false;
}

async function unregister(): Promise<boolean> {
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = (await reg?.pushManager?.getSubscription()) ?? null;
  if (sub || pushStore.get().sent) await giveUp(sub);
  else await clearDrops();
  return !pushStore.get().drop.length;
}

// ---------------------------------------------------------------- State

export type PushSupport = 'yes' | 'install' | 'no';

/** iPhone and iPad allow push only to a site opened from the Home Screen. */
export function pushSupport(): PushSupport {
  if (typeof window === 'undefined') return 'no';
  const nav = navigator as Navigator & { standalone?: boolean };
  const apple = /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  if (apple && nav.standalone !== true) return 'install';
  return 'serviceWorker' in nav && 'PushManager' in window && 'Notification' in window ? 'yes' : 'no';
}

interface PushStatus {
  busy: boolean;
  fault: PushFault | null;
}

const IDLE: PushStatus = { busy: false, fault: null };
let status = IDLE;
const listeners = new Set<() => void>();
const setStatus = (next: PushStatus) => {
  status = next;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Why the last try failed. */
export const pushFault = () => status.fault;

let queue: Promise<boolean> = Promise.resolve(true);
let latest: PushWants | null = null;

/**
 * Brings the Worker in line with `wants`: one at a time, and only the newest of those waiting.
 * False when it has to be tried again.
 */
export function syncPush(wants: PushWants | null): Promise<boolean> {
  latest = wants;
  const turn = queue.then(async () => {
    if (wants !== latest) return true;
    try {
      const done = await (wants && systemPermission() === 'granted' ? register(wants) : unregister());
      // Only a sign-up that worked answers one that failed.
      if (wants && status.fault === 'failed') setStatus({ ...status, fault: null });
      return done;
    } catch (err) {
      const fault = err instanceof PushError ? err.fault : 'failed';
      if (fault === 'full') pushStore.set((prev) => ({ ...prev, on: false }));
      setStatus({ ...status, fault });
      return fault === 'full';
    }
  });
  queue = turn;
  return turn;
}

/** Called from the switch itself: browsers show their question only for a click. */
export async function setPush(
  on: boolean,
  follows: Follows,
  prefs: FollowAlerts,
  automations: Automation[],
  ask: () => Promise<SystemPermission>
): Promise<void> {
  if (status.busy) return;
  setStatus({ busy: true, fault: null });
  try {
    if (on && (await ask()) !== 'granted') return;
    pushStore.set((prev) => ({ ...prev, on }));
    await syncPush(pushWants(on, follows, prefs, automations));
    // PushSync may have queued newer turns, which replace this one.
    let last;
    do await (last = queue);
    while (last !== queue);
    const { fault } = status;
    if (on && fault && !pushStore.get().sent) {
      // A first try that fails leaves nothing behind: its reply may be all that was lost.
      pushStore.set((prev) => ({ ...prev, on: false }));
      await syncPush(null);
      setStatus({ ...status, fault });
    }
  } finally {
    setStatus({ ...status, busy: false });
  }
}

/** Whether there is anything to bring in line on this page. */
export function pushConcerned({ on, sent, drop }: PushRecord): boolean {
  return pushSupport() === 'yes' && (on || Boolean(sent) || drop.length > 0 || systemPermission() === 'granted');
}

/** `support` is null until it is known; the switch is left out where alerts aren't set up. */
export function usePush() {
  const [support, setSupport] = useState<PushSupport | null>(null);
  const record = pushStore.use();
  const { busy, fault } = useSyncExternalStore(subscribe, () => status, () => IDLE);

  useEffect(() => {
    let cancelled = false;
    const can = pushSupport();
    if (can === 'no') setSupport('no');
    else {
      serverKey().then(
        (key) => !cancelled && setSupport(key || pushStore.get().on ? can : 'no'),
        // A reader who has it on can still switch it off during an outage.
        () => !cancelled && setSupport(pushStore.get().on ? can : 'no')
      );
    }
    return () => {
      cancelled = true;
    };
  }, []);

  return { support, on: record.on, busy, fault };
}
