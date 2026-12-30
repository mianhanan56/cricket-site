'use client';

// One WebSocket to the Worker's live hub per page, held outside React so no
// render or remount can open a second. While it can't deliver, a long poll of the
// same hub does (longPoll.ts). Each store's own poll stays underneath: a healthy
// topic slows it to a reconcile.

import { useSyncExternalStore } from 'react';
import { WORKER_URL } from '../api';
import { acceptFrame, isLiveFrame, type FrameVerdict, type LiveFrame, type SeqBook } from './frames';
import { createLongPoll } from './longPoll';

export type LiveStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'unavailable' | 'disabled';

type Handler = (frame: LiveFrame, verdict: FrameVerdict) => void;

const ENABLED = process.env.NEXT_PUBLIC_LIVE_WS !== 'off';
const WORKER = WORKER_URL.replace(/\/$/, '');
const LIVE_URL = process.env.NEXT_PUBLIC_LIVE_WS_URL ?? `${WORKER.replace(/^http/, 'ws')}/live`;

const HEARTBEAT_MS = 25_000;
// Two missed pongs and the connection is treated as dead, even if the browser hasn't noticed.
const SILENCE_MS = 65_000;
const MAX_RETRY_MS = 30_000;
// A Worker without the hub fails every handshake; past this many, retry slowly.
const UNAVAILABLE_AFTER = 5;
const UNAVAILABLE_RETRY_MS = 120_000;
// A blocked socket hangs rather than fails, so the long poll doesn't wait for an error.
const LONG_POLL_AFTER_MS = 3_000;
// How long a topic the long poll was delivering may wait for its first frame on the socket.
const HANDOVER_MS = 5_000;
// Navigating between pages drops and re-adds topics; don't hang up in between.
const IDLE_CLOSE_MS = 20_000;

const live = {
  ws: null as WebSocket | null,
  status: (ENABLED ? 'idle' : 'disabled') as LiveStatus,
  topics: new Map<string, Set<Handler>>(),
  /** Topics wanted with the tab hidden too, and by how many. */
  background: new Map<string, number>(),
  /** Topics that have delivered a frame on the current connection. */
  ready: new Set<string>(),
  /** Ready topics the long poll left behind, until the socket delivers them. */
  carried: new Set<string>(),
  book: new Map() as SeqBook,
  failures: 0,
  everOpened: false,
  lastMessageAt: 0,
  retryTimer: null as ReturnType<typeof setTimeout> | null,
  heartbeat: null as ReturnType<typeof setInterval> | null,
  idleTimer: null as ReturnType<typeof setTimeout> | null,
  longPollTimer: null as ReturnType<typeof setTimeout> | null,
  /** The long poll has been this page's way in, so the next gap starts it without the wait. */
  longPollWorked: false,
  statusListeners: new Set<() => void>(),
  resyncListeners: new Set<() => void>(),
  bound: false,
};

const isHidden = () => document.visibilityState === 'hidden';
/** Whether to keep a way in to the hub: on screen, or while something waits on it behind. */
const awake = () => !isHidden() || live.background.size > 0;

function notify() {
  live.statusListeners.forEach((l) => l());
}

function setStatus(next: LiveStatus) {
  if (live.status === next) return;
  live.status = next;
  notify();
}

function send(message: object) {
  if (live.ws?.readyState === WebSocket.OPEN) live.ws.send(JSON.stringify(message));
}

const longPoll = createLongPoll({
  topics: () => [...(isHidden() ? live.background : live.topics).keys()],
  held: (topic) => live.book.get(topic),
  onFrames: (frames) => {
    live.longPollWorked = true;
    frames.forEach(onFrame);
  },
  onRestart: () => {
    live.ready.clear();
    notify();
  },
  onChange: (up) => {
    if (!up && live.status !== 'open') live.ready.clear();
    notify();
  },
});

/** Brings the long poll in if the socket still isn't open shortly. */
function armLongPoll() {
  if (live.longPollTimer || longPoll.running() || !awake()) return;
  live.longPollTimer = setTimeout(
    () => {
      live.longPollTimer = null;
      if (live.status !== 'open' && live.topics.size) longPoll.start();
    },
    live.longPollWorked ? 0 : LONG_POLL_AFTER_MS
  );
}

function stopLongPoll() {
  if (live.longPollTimer) clearTimeout(live.longPollTimer);
  live.longPollTimer = null;
  longPoll.stop();
}

/** Topics the socket was refused, or never got, go back to polling instead of staying live on the long poll's word. */
function checkHandover(socket: WebSocket) {
  if (live.ws !== socket) return;
  const missing = [...live.carried].filter((t) => live.ready.delete(t));
  live.carried.clear();
  if (missing.length) notify();
}

function clearTimers() {
  if (live.heartbeat) clearInterval(live.heartbeat);
  live.heartbeat = null;
  if (live.retryTimer) clearTimeout(live.retryTimer);
  live.retryTimer = null;
}

/** Forget a socket without waiting on its close handshake, which a dead link may never finish. */
function drop(socket: WebSocket) {
  socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
  try {
    socket.close(1000);
  } catch {
    // Already closing.
  }
  if (live.ws === socket) live.ws = null;
  if (live.heartbeat) clearInterval(live.heartbeat);
  live.heartbeat = null;
  if (live.ready.size && !longPoll.up()) {
    live.ready.clear();
    notify();
  }
}

function scheduleRetry() {
  if (!live.topics.size) return setStatus('idle');
  live.failures += 1;
  // Only a Worker that has never answered is written off; an outage keeps retrying at the normal cap.
  const unavailable = !live.everOpened && live.failures >= UNAVAILABLE_AFTER;
  setStatus(unavailable ? 'unavailable' : 'reconnecting');
  // A hidden tab nothing waits on reconnects when it comes back rather than on a throttled timer.
  if (!awake()) return;
  armLongPoll();
  const delay = unavailable
    ? UNAVAILABLE_RETRY_MS
    : Math.min(1_000 * 2 ** (live.failures - 1), MAX_RETRY_MS) + Math.random() * 500;
  live.retryTimer = setTimeout(() => {
    live.retryTimer = null;
    connect();
  }, delay);
}

const isStaleFrame = (value: unknown): value is { topic: string } =>
  !!value &&
  typeof value === 'object' &&
  (value as { type?: unknown }).type === 'topic:stale' &&
  typeof (value as { topic?: unknown }).topic === 'string';

function onMessage(raw: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (isLiveFrame(parsed)) live.carried.delete(parsed.topic);
  onFrame(parsed);
}

function onFrame(parsed: unknown) {
  if (isStaleFrame(parsed)) {
    // The hub can't read this topic upstream; poll the API at full speed until its next update.
    if (live.ready.delete(parsed.topic)) notify();
    return;
  }
  if (!isLiveFrame(parsed)) return;
  const handlers = live.topics.get(parsed.topic);
  if (!handlers?.size) return;
  const verdict = acceptFrame(live.book, parsed);
  if (verdict === 'skip') return;
  if (!live.ready.has(parsed.topic)) {
    live.ready.add(parsed.topic);
    notify();
  }
  handlers.forEach((h) => h(parsed as LiveFrame, verdict));
}

function connect() {
  if (!ENABLED || typeof window === 'undefined' || !live.topics.size) return;
  bindLifecycle();
  if (live.ws?.readyState !== WebSocket.OPEN) armLongPoll();
  const current = live.ws;
  if (current && (current.readyState === WebSocket.CONNECTING || current.readyState === WebSocket.OPEN)) return;
  if (live.retryTimer) return;

  setStatus(live.everOpened || live.failures ? 'reconnecting' : 'connecting');
  let socket: WebSocket;
  try {
    socket = new WebSocket(LIVE_URL);
  } catch {
    scheduleRetry();
    return;
  }
  live.ws = socket;

  socket.onopen = () => {
    const reconnected = live.everOpened;
    live.everOpened = true;
    live.failures = 0;
    live.lastMessageAt = Date.now();
    live.longPollWorked = false;
    setStatus('open');
    // After the status, so topics the poll was delivering stay ready until the socket's snapshots land.
    live.carried = new Set(live.ready);
    stopLongPoll();
    if (live.carried.size) setTimeout(() => checkHandover(socket), HANDOVER_MS);
    if (live.topics.size) send({ type: 'subscribe', topics: [...live.topics.keys()] });
    live.heartbeat = setInterval(() => {
      if (Date.now() - live.lastMessageAt > SILENCE_MS) {
        drop(socket);
        scheduleRetry();
        return;
      }
      send({ type: 'ping' });
    }, HEARTBEAT_MS);
    // Whatever happened while the socket was down is only on the API now.
    if (reconnected) live.resyncListeners.forEach((l) => l());
  };
  socket.onmessage = (e) => {
    live.lastMessageAt = Date.now();
    if (typeof e.data === 'string') onMessage(e.data);
  };
  socket.onclose = () => {
    drop(socket);
    scheduleRetry();
  };
  socket.onerror = () => {
    // A close event always follows; the retry is scheduled there.
  };
}

function reconnectNow() {
  if (!live.topics.size) return;
  if (live.ws?.readyState !== WebSocket.OPEN) armLongPoll();
  const open = live.ws?.readyState === WebSocket.OPEN || live.ws?.readyState === WebSocket.CONNECTING;
  if (open) return;
  clearTimers();
  live.failures = Math.min(live.failures, UNAVAILABLE_AFTER - 1);
  connect();
}

function bindLifecycle() {
  if (live.bound) return;
  live.bound = true;
  document.addEventListener('visibilitychange', () => {
    if (!awake()) return stopLongPoll();
    // The long poll asks for other topics now.
    longPoll.refresh();
    if (!isHidden()) reconnectNow();
  });
  window.addEventListener('online', () => {
    // Out of its backoff, to start over with the connection.
    if (!longPoll.up()) stopLongPoll();
    reconnectNow();
  });
  // Closing on pagehide keeps the page eligible for the back/forward cache.
  window.addEventListener('pagehide', () => {
    stopLongPoll();
    if (live.ws) drop(live.ws);
    clearTimers();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) reconnectNow();
  });
}

/**
 * Receive a topic's frames. The socket opens with the first subscription and
 * closes a little after the last one goes. `background` keeps it up with the tab hidden. Returns the unsubscribe.
 */
export function subscribeLive(topic: string, handler: Handler, { background = false } = {}): () => void {
  if (!ENABLED || typeof window === 'undefined') return () => undefined;
  if (live.idleTimer) clearTimeout(live.idleTimer);
  live.idleTimer = null;
  if (background) live.background.set(topic, (live.background.get(topic) ?? 0) + 1);

  let handlers = live.topics.get(topic);
  if (!handlers) {
    handlers = new Set();
    live.topics.set(topic, handlers);
    send({ type: 'subscribe', topics: [topic] });
    longPoll.refresh();
  }
  handlers.add(handler);
  connect();

  return () => {
    if (background) {
      const left = (live.background.get(topic) ?? 1) - 1;
      if (left > 0) live.background.set(topic, left);
      else live.background.delete(topic);
    }
    const set = live.topics.get(topic);
    if (!set?.delete(handler) || set.size) return;
    live.topics.delete(topic);
    live.book.delete(topic);
    if (live.ready.delete(topic)) notify();
    send({ type: 'unsubscribe', topics: [topic] });
    if (live.topics.size) return;
    live.idleTimer = setTimeout(() => {
      live.idleTimer = null;
      if (live.topics.size) return;
      stopLongPoll();
      if (live.ws) drop(live.ws);
      clearTimers();
      live.failures = 0;
      setStatus('idle');
    }, IDLE_CLOSE_MS);
  };
}

/** True once a topic has delivered on the connection that is open now. */
export function isTopicLive(topic: string): boolean {
  return getLiveStatus() === 'open' && live.ready.has(topic);
}

/** `open` by either route: the socket, or the long poll standing in for it. */
function getLiveStatus(): LiveStatus {
  return longPoll.up() ? 'open' : live.status;
}

/** Called whenever the status or any topic's readiness changes. */
export function onLiveChange(listener: () => void): () => void {
  live.statusListeners.add(listener);
  return () => live.statusListeners.delete(listener);
}

/** Called after a reconnect, when anything missed while down has to come from the API. */
export function onLiveResync(listener: () => void): () => void {
  live.resyncListeners.add(listener);
  return () => live.resyncListeners.delete(listener);
}

export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(onLiveChange, getLiveStatus, () => (ENABLED ? 'idle' : 'disabled'));
}
