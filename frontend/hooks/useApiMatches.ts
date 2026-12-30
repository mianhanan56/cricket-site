'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CommentaryBall,
  InningsScore,
  Match,
  MatchConditions,
  MatchEvent,
  MatchFormat,
  OverSummary,
  FeedNote,
  SquadPlayer,
} from '@/types';
import {
  getApiMatches,
  getApiInningsFeed,
  getApiMatchInfo,
  getApiMatchStory,
  getApiMatchView,
  matchesOf,
} from '@/lib/api';
import type { ApiMatchList } from '@/lib/api';
import type { MatchFigures, MatchStory, MatchView } from '@/lib/matchView';
import { cardBehind, keepNewest, leftBehind } from '@/lib/liveScore';
import { dedupeDeliveries, feedLag } from '@/lib/balls';
import { DEFAULT_BALLS_PER_OVER } from '@/lib/overs';
import {
  applyMatchesFrame,
  mergeFeedItems,
  keepMoved,
  noteMoved,
  reuseUnchanged,
  sameItems,
  type FrameVerdict,
  type LiveFrame,
  type MovedAt,
} from '@/lib/live/frames';
import { isTopicLive, onLiveChange, onLiveResync, subscribeLive } from '@/lib/live/socket';

// The Worker's live hub pushes changes, by socket or long poll (lib/live/socket). This
// poll stays underneath: the last resort when neither gets through, and only a rare
// safety net when one does.
const DEFAULT_INTERVAL_MS = 10_000;

/** The hub's topic for the decoded match list. */
const LIST_TOPIC = 'list';

/**
 * Poll cadence while the socket is delivering. Missed list frames already trigger a
 * re-read (`gap`), and a reconnect resyncs; this only catches a topic the hub has
 * silently stopped refreshing.
 */
const RECONCILE_MS = 5 * 60_000;

// Components mounting together on one page share a single entry revalidation.
const ENTRY_DEDUPE_MS = 1_000;

// The card and the feed are cached apart, so one can land older than the other: read again
// after this, then twice and three times it. No more, since a small match's feed can trail for good.
const CATCH_UP_MS = 3_000;
const MAX_CATCH_UPS = 3;

/** Enough history for the strips; MatchDetail merges deeper history itself. */
const FEED_CAP = { balls: 360, events: 120, overs: 60, notes: 160 };

/**
 * The cadence for a match that is not being played — fast enough to notice a
 * toss, cheap enough to leave open.
 */
export const IDLE_INTERVAL_MS = 30_000;

/**
 * A hidden tab polls only for a subscriber that asked to (the alert engine, when
 * a browser notification is waiting on it), and no faster than this — Chrome
 * holds a long-hidden tab's timers to about once a minute regardless.
 */
export const HIDDEN_INTERVAL_MS = 60_000;

// Each consecutive failure doubles the wait, up to this ceiling.
const MAX_BACKOFF_MS = 5 * 60_000;

/** A poll's cadence: with the socket delivering it is only a check, no faster than the reconcile rate. */
const cadence = (every: number, socketLive: boolean): number => (socketLive ? Math.max(every, RECONCILE_MS) : every);

/** The wait after `failures` failed polls in a row: doubling, capped. */
const backoff = (every: number, failures: number): number =>
  failures ? Math.min(every * 2 ** failures, MAX_BACKOFF_MS) : every;

export interface UseApiMatchesResult {
  matches: Match[];
  /** True only during the very first load, so callers can skip a flash of empty. */
  isLoading: boolean;
  /** True while a poll retries after an error — what a Retry button spins on. */
  isRefreshing: boolean;
  error: Error | null;
  /** When the last successful poll landed. */
  lastUpdated: Date | null;
  /** Force a poll now — resets any backoff. */
  refresh: () => void;
}

export interface UseApiMatchesOptions {
  /** Server-rendered matches to show until the first poll returns. */
  initial?: Match[];
  intervalMs?: number;
  /** Set false to stop polling entirely (e.g. on a tab that isn't visible). */
  enabled?: boolean;
  /** Keep polling while the tab is hidden, at `HIDDEN_INTERVAL_MS` at most. */
  background?: boolean;
}

// ---------------------------------------------------------------------------
// One shared channel for the match list. Every subscriber reads the same
// snapshot; the channel polls at the fastest interval any live subscriber asks
// for, so the home board, the hero, the alert engine and search cost one
// request per tick between them instead of one each.
// ---------------------------------------------------------------------------

interface ChannelState {
  matches: Match[];
  lastUpdated: Date | null;
  error: Error | null;
  isRefreshing: boolean;
  /** The first poll has resolved, successfully or not. */
  settled: boolean;
}

const SERVER_STATE: ChannelState = {
  matches: [],
  lastUpdated: null,
  error: null,
  isRefreshing: false,
  settled: false,
};

const channel = {
  state: SERVER_STATE,
  listeners: new Set<() => void>(),
  subscribers: new Map<number, { interval: number; background: boolean }>(),
  nextId: 0,
  timer: null as ReturnType<typeof setTimeout> | null,
  abort: null as AbortController | null,
  failures: 0,
  // A poll is running. Kept off the published state so a routine poll doesn't re-render every
  // subscriber; `isRefreshing` is only published while an error shows (the retry spinner).
  inFlight: false,
  visibilityBound: false,
  /** The last list body, poll's or socket's — the base socket diffs apply to. */
  list: null as ApiMatchList | null,
  moved: new Map() as MovedAt,
  lastPollAt: 0,
  entryTimer: null as ReturnType<typeof setTimeout> | null,
  unsubscribeLive: null as (() => void) | null,
};

function emit(patch: Partial<ChannelState>) {
  channel.state = { ...channel.state, ...patch };
  channel.listeners.forEach((l) => l());
}

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function wantedInterval(): number | null {
  const subs = [...channel.subscribers.values()];
  if (!isHidden()) {
    if (!subs.length) return null;
    const fastest = Math.min(...subs.map((s) => s.interval));
    return cadence(fastest, isTopicLive(LIST_TOPIC));
  }
  const background = subs.filter((s) => s.background);
  return background.length ? Math.max(HIDDEN_INTERVAL_MS, Math.min(...background.map((s) => s.interval))) : null;
}

function clearTimer() {
  if (channel.timer) clearTimeout(channel.timer);
  channel.timer = null;
}

function schedule(delay: number) {
  clearTimer();
  channel.timer = setTimeout(poll, Math.max(0, delay));
}

async function poll(): Promise<void> {
  const interval = wantedInterval();
  if (interval === null) {
    clearTimer();
    return;
  }
  // A hidden tab with no background subscriber parks; the visibility listener restarts it.

  channel.abort?.abort();
  const controller = new AbortController();
  channel.abort = controller;
  const askedAt = Date.now();
  channel.lastPollAt = askedAt;
  channel.inFlight = true;
  if (channel.state.error) emit({ isRefreshing: true });

  try {
    const list = await getApiMatches({ signal: controller.signal });
    if (controller.signal.aborted) return;

    channel.failures = 0;
    channel.inFlight = false;
    // Once the hub can't read the list, its last frames are the older copy.
    const kept = isTopicLive(LIST_TOPIC) ? keepMoved(list, channel.list, channel.moved, askedAt) : list;
    land(kept, { isRefreshing: false });
    schedule(wantedInterval() ?? interval);
  } catch (err) {
    if (controller.signal.aborted) return;
    channel.inFlight = false;
    channel.failures += 1;
    emit({
      error: err instanceof Error ? err : new Error(String(err)),
      isRefreshing: false,
      settled: true,
    });
    schedule(backoff(interval, channel.failures));
  }
}

/**
 * A fresh list from either source; one that went backwards keeps the newer copy, and an
 * unchanged match keeps its object, so most polls leave every memo keyed on it alone.
 */
function land(list: ApiMatchList, patch: Partial<ChannelState> = {}) {
  channel.list = list;
  const prev = channel.state.matches;
  emit({
    matches: reuseUnchanged(prev, keepNewest(prev, matchesOf(list))),
    lastUpdated: new Date(),
    error: null,
    settled: true,
    ...patch,
  });
}

function onMatchesFrame(frame: LiveFrame, verdict: FrameVerdict) {
  const list = applyMatchesFrame(channel.list, frame);
  // A diff with nothing to apply it to, or after a missed one: the API has the whole list.
  if (!list || verdict === 'gap') refreshMatches();
  if (!list) return;
  noteMoved(channel.moved, channel.list, frame, verdict, Date.now());
  land(list);
}

/** Poll now if the data is older than the wanted interval, else when it will be. */
function reschedule() {
  const interval = wantedInterval();
  if (interval === null) {
    clearTimer();
    // An aborted poll never reaches the line that clears the flag, and a flag
    // left set would stop the next page's poll from ever starting.
    channel.abort?.abort();
    channel.abort = null;
    channel.inFlight = false;
    if (channel.state.isRefreshing) emit({ isRefreshing: false });
    return;
  }
  if (channel.inFlight) return;
  const age = channel.state.lastUpdated ? Date.now() - channel.state.lastUpdated.getTime() : Infinity;
  schedule(backoff(interval, channel.failures) - age);
}

function bindVisibility() {
  if (channel.visibilityBound) return;
  channel.visibilityBound = true;
  // Nothing proves a hidden tab got every frame, so coming back reconciles with the API.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !channel.subscribers.size) return;
    // The socket may have died unseen, so its last frames no longer outrank the API.
    channel.moved.clear();
    channel.failures = 0;
    clearTimer();
    void poll();
  });
  onLiveChange(() => {
    if (channel.subscribers.size) reschedule();
  });
  onLiveResync(() => {
    if (channel.subscribers.size) refreshMatches();
  });
}

/**
 * A page that shows the list asks the API when it opens, unless the socket is
 * already delivering it: the cached list renders at once and the answer
 * replaces it. Everything mounting in the same pass shares one request.
 */
function revalidateOnEntry() {
  if (channel.entryTimer) return;
  channel.entryTimer = setTimeout(() => {
    channel.entryTimer = null;
    if (!channel.subscribers.size || channel.inFlight || isTopicLive(LIST_TOPIC)) return;
    if (Date.now() - channel.lastPollAt < ENTRY_DEDUPE_MS) return;
    refreshMatches();
  }, 0);
}

function register(intervalMs: number, background: boolean): () => void {
  const id = channel.nextId++;
  channel.subscribers.set(id, { interval: intervalMs, background });
  bindVisibility();
  if (!channel.unsubscribeLive) channel.unsubscribeLive = subscribeLive(LIST_TOPIC, onMatchesFrame);
  reschedule();
  revalidateOnEntry();
  return () => {
    channel.subscribers.delete(id);
    if (!channel.subscribers.size && channel.unsubscribeLive) {
      channel.unsubscribeLive();
      channel.unsubscribeLive = null;
    }
    reschedule();
  };
}

const subscribeState = (listener: () => void) => {
  channel.listeners.add(listener);
  return () => channel.listeners.delete(listener);
};
const getState = () => channel.state;
const getServerState = () => SERVER_STATE;

function refreshMatches(): void {
  channel.failures = 0;
  clearTimer();
  void poll();
}

/**
 * Subscribe to the shared upstream match list.
 *
 *   - Pauses while the tab is hidden (unless a `background` subscriber needs it),
 *     and polls immediately on return.
 *   - Backs off exponentially on failure.
 *   - Keeps the last good data on error — a failed poll shows stale scores,
 *     never an empty list.
 *   - A subscriber that stops polling keeps the last list it saw, rather than
 *     falling back to its seed.
 */
export function useApiMatches(options: UseApiMatchesOptions = {}): UseApiMatchesResult {
  const { initial = [], intervalMs = DEFAULT_INTERVAL_MS, enabled = true, background = false } = options;
  const snapshot = useSyncExternalStore(subscribeState, getState, getServerState);

  useEffect(() => {
    if (!enabled) return;
    return register(intervalMs, background);
  }, [enabled, intervalMs, background]);

  const lastSeen = useRef<Match[] | null>(null);
  const live = enabled && snapshot.lastUpdated ? snapshot.matches : null;
  if (live) lastSeen.current = live;

  const refresh = useCallback(() => refreshMatches(), []);

  return {
    matches: live ?? lastSeen.current ?? initial,
    isLoading: enabled && !snapshot.settled && initial.length === 0,
    isRefreshing: enabled && snapshot.isRefreshing,
    error: enabled ? snapshot.error : null,
    lastUpdated: lastSeen.current ? snapshot.lastUpdated : null,
    refresh,
  };
}

export interface UseApiMatchResult extends Omit<UseApiMatchesResult, 'matches'> {
  /** Null once polling has run and the id is no longer in the upstream's window. */
  match: Match | null;
}

/**
 * Track one match by the upstream key.
 *
 * Deliberately built on the same list poll rather than a per-match endpoint:
 * `/matches/list` carries every match the upstream knows about, so the detail page
 * shares the Worker's cache entry with the home page instead of adding a second
 * upstream call per viewer.
 */
export function useApiMatch(
  id: string,
  options: { initial?: Match | null; intervalMs?: number; enabled?: boolean } = {}
): UseApiMatchResult {
  const { initial = null, intervalMs, enabled } = options;

  const { matches, ...rest } = useApiMatches({
    initial: initial ? [initial] : [],
    intervalMs,
    enabled,
  });

  // Before the first poll lands, `matches` is just the seed — trust `initial`.
  // After it lands, a missing id means the upstream has aged the match out; keep
  // showing the last known state rather than blanking the page.
  const found = matches.find((m) => m.id === id) ?? null;

  return { ...rest, match: found ?? initial };
}

/** What is held of one match. */
interface Extras {
  innings: InningsScore[];
  commentary: CommentaryBall[];
  events: MatchEvent[];
  overs: OverSummary[];
  notes: FeedNote[];
  figures: MatchFigures | null;
  story: MatchStory | null;
  /** Moves as there is more of the story to read. */
  stamp: string;
  /** The newest feed row held with none missing behind it. */
  newest: number | null;
  /** Times the feed was picked up again with balls missing in between. */
  breaks: number;
}

const NO_EXTRAS: Extras = {
  innings: [],
  commentary: [],
  events: [],
  overs: [],
  notes: [],
  figures: null,
  story: null,
  stamp: '',
  newest: null,
  breaks: 0,
};

/** A view that came with the page. Its feed is cut short, so nothing is claimed to be held without a gap. */
function fromView(view: MatchView | null | undefined): Extras {
  if (!view) return NO_EXTRAS;
  const { balls, events, overs, notes, figures, story, stamp } = view;
  return { ...NO_EXTRAS, innings: view.innings.filter((i) => i !== null), commentary: balls, events, overs, notes, figures, story, stamp };
}

// The last matches read, so moving between the home page and a match opens on what the page
// before had, not on the copy that came with the HTML. Written only from effects, never on a server.
const heldExtras = new Map<string, Extras>();
const MAX_HELD_EXTRAS = 12;

function holdExtras(key: string, extras: Extras) {
  heldExtras.delete(key);
  heldExtras.set(key, extras);
  if (heldExtras.size > MAX_HELD_EXTRAS) heldExtras.delete(heldExtras.keys().next().value as string);
}

/** Where a view of a match starts: the further on of what is held and what came with the page, unless play has left both behind. */
function openingExtras(
  held: Extras | undefined,
  seed: Extras,
  list: InningsScore[] | undefined,
  ballsPerOver?: number
): Extras {
  const from = held && !cardBehind(held.innings, seed.innings, ballsPerOver) ? held : seed;
  return leftBehind(from.innings, list, ballsPerOver) ? NO_EXTRAS : from;
}

export interface UseApiMatchExtrasResult {
  /** Innings with batting cards, in innings order. Empty until the first fetch. */
  innings: InningsScore[];
  /** Deliveries, newest first. */
  commentary: CommentaryBall[];
  /**
   * Non-delivery events from the same feed — wickets, ends of overs, the toss,
   * milestones — newest first.
   */
  events: MatchEvent[];
  /** End-of-over cards from the same feed, newest first. */
  overs: OverSummary[];
  /** Notes, stat cards and reviews from the same feed. */
  notes: FeedNote[];
  /** Worked out by the Worker from the same card and balls; null unless the match is live. */
  figures: MatchFigures | null;
  /** The match so far, from the card and the balls carried; `useMatchStory` reads the whole of it. */
  story: MatchStory | null;
  stamp: string;
  breaks: number;
  loaded: boolean;
  /** When the ball feed last arrived — the clock a stale-stoppage check reads. */
  fetchedAt: number | null;
}

/**
 * One match's card, newest balls and figures, as the Worker builds them (`/match/view`), kept up by the
 * live hub's `match` topic. A failed read keeps what is shown.
 */
export function useApiMatchExtras(
  matchKey: string,
  options: {
    format: MatchFormat;
    enabled?: boolean;
    intervalMs?: number;
    /** False on a finished match: its card is final, so it is read once and the polling stops. */
    repeat?: boolean;
    ballsPerOver?: number;
    /** What the server read for the page, shown until the first fetch answers. */
    initial?: MatchView | null;
    /** The match list's innings, to tell when what is held is too old to open on. */
    listInnings?: InningsScore[];
  }
): UseApiMatchExtrasResult {
  const { format, enabled = true, intervalMs = DEFAULT_INTERVAL_MS, repeat = true, ballsPerOver, initial, listInnings } = options;

  const [extras, setExtras] = useState<Extras>(() =>
    // A finished match reads its card once, so it starts from the page's rather than one held from play.
    openingExtras(repeat ? heldExtras.get(matchKey) : undefined, fromView(initial), listInnings, ballsPerOver)
  );
  const [loaded, setLoaded] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);

  const active = enabled && Boolean(matchKey);
  const extrasRef = useRef(extras);
  const keyRef = useRef(matchKey);

  useEffect(() => {
    if (!active) return;
    // Held items are merged into, so another match's must not carry over.
    if (keyRef.current !== matchKey) {
      keyRef.current = matchKey;
      extrasRef.current = NO_EXTRAS;
      setExtras(extrasRef.current);
      setLoaded(false);
      setFetchedAt(null);
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    const controller = new AbortController();
    const topic = `match:${matchKey}`;
    const socketLive = () => isTopicLive(topic);
    let wasLive = false;
    let catchUp: ReturnType<typeof setTimeout> | null = null;
    let catchUps = 0;
    // The oldest row of the last push, and whether something is missing between it and the last read.
    let pushFloor: number | null = null;
    let gap = false;
    // What came with the page may be many overs old: the first answer's balls replace it, not join it.
    let seeded = extrasRef.current.newest === null;
    // The hub opens with the last frame it sent, which a read here may have passed.
    let opening = true;

    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    const readSoon = () => {
      if (catchUp || catchUps >= MAX_CATCH_UPS || cancelled) return;
      catchUps += 1;
      catchUp = setTimeout(() => {
        catchUp = null;
        void run(true);
      }, CATCH_UP_MS * catchUps);
    };

    /** Reads again shortly while something is missing or the card and the feed tell different moments. */
    const checkInStep = (live: boolean, refused: boolean) => {
      const { commentary, innings } = extrasRef.current;
      // A live push is as fresh as a read can be; only what it left out needs one. A finished match
      // is read again until the Worker has heard that it finished.
      const behind = repeat
        ? gap || refused || (!socketLive() && feedLag(commentary, innings, ballsPerOver || DEFAULT_BALLS_PER_OVER) !== 0)
        : live;
      if (behind) return readSoon();
      if (catchUp) clearTimeout(catchUp);
      catchUp = null;
      catchUps = 0;
    };

    const take = (view: MatchView, pushed: boolean) => {
      const prev = extrasRef.current;
      // A push leaves out the finished innings the first read brought; one held from mid-innings isn't it.
      const held = (i: number) => (prev.innings[i]?.phase === 'COMPLETED' ? prev.innings[i] : undefined);
      const innings = view.innings.map((inn, i) => inn ?? held(i)).filter((inn) => inn !== undefined);
      const whole = innings.length === view.innings.length;

      let restart = false;
      let newest = prev.newest;
      if (pushed) {
        pushFloor = view.floor;
        gap ||= !whole || newest === null || (view.floor !== null && view.floor > newest);
        if (!gap) newest = Math.max(newest ?? 0, view.newest ?? 0);
      } else {
        gap = pushFloor !== null && view.newest !== null && view.newest < pushFloor;
        restart = newest !== null && view.floor !== null && view.floor > newest;
        newest = view.newest === null ? newest : Math.max(newest ?? 0, view.newest);
      }

      // Later pushes may go back: the hub has made sure that is a scorer's correction.
      const older = (!pushed || opening) && cardBehind(innings, prev.innings, ballsPerOver);
      if (pushed) opening = false;
      const forward = whole && innings.length > 0 && !older;
      const same = forward && JSON.stringify(innings) === JSON.stringify(prev.innings);
      const base = restart || (seeded && view.newest !== null) ? NO_EXTRAS : prev;
      if (view.newest !== null) seeded = false;
      const next: Extras = {
        innings: forward && !same ? innings : prev.innings,
        commentary: merged(prev.commentary, dedupeDeliveries(mergeFeedItems(base.commentary, view.balls, FEED_CAP.balls))),
        events: merged(prev.events, mergeFeedItems(base.events, view.events, FEED_CAP.events)),
        overs: merged(prev.overs, mergeFeedItems(base.overs, view.overs, FEED_CAP.overs)),
        notes: merged(prev.notes, mergeFeedItems(base.notes, view.notes, FEED_CAP.notes)),
        figures: !forward || JSON.stringify(view.figures) === JSON.stringify(prev.figures) ? prev.figures : view.figures,
        story: view.story ?? prev.story,
        stamp: forward ? view.stamp : prev.stamp,
        newest,
        breaks: prev.breaks + (restart ? 1 : 0),
      };
      extrasRef.current = next;
      holdExtras(matchKey, next);
      setExtras(next);
      // Set even when nothing changed: it is the clock a stale-stoppage check reads.
      setFetchedAt(Date.now());
      setLoaded(true);
      checkInStep(view.figures !== null, pushed && older);
    };

    async function run(again = false): Promise<void> {
      clear();
      // Same as the list poll: park the chain rather than re-arm a throttled
      // timer, and let the visibility listener below resume it.
      if (isHidden()) return;

      const view = await getApiMatchView(matchKey, { format, final: !repeat, signal: controller.signal, again }).catch(() => null);
      if (cancelled || controller.signal.aborted) return;

      // Only overwrite on success — a failed poll keeps the last good card
      // rather than emptying the tab.
      if (view) take(view, false);

      // The same exponential back-off `useApiMatches` uses, and for the same reason: a struggling
      // Worker should not be asked twice a second while it recovers.
      failures = view ? 0 : failures + 1;

      if (!repeat) {
        if (!view) readSoon();
        return;
      }
      // Two reads can overlap; only one may leave a timer behind.
      clear();
      timer = setTimeout(run, backoff(cadence(intervalMs, socketLive() && !gap), failures));
    }

    void run();

    const onVisible = () => {
      if (repeat && document.visibilityState === 'visible') void run();
    };
    document.addEventListener('visibilitychange', onVisible);

    // A finished match's card is final; only a live one is worth a socket topic.
    const offLive = repeat
      ? [
          subscribeLive(topic, (frame) => {
            const view = frame.data as MatchView | undefined;
            if (!cancelled && Array.isArray(view?.innings) && Array.isArray(view?.balls)) take(view, true);
          }),
          onLiveResync(() => void run()),
          onLiveChange(() => {
            const now = socketLive();
            if (now && !wasLive) opening = true;
            if (now !== wasLive && timer) {
              // Losing the socket puts the fast poll straight back; gaining it slows the poll to a check.
              clear();
              timer = now ? setTimeout(run, cadence(intervalMs, true)) : null;
              if (!now) void run();
            }
            wasLive = now;
          }),
        ]
      : [];

    return () => {
      cancelled = true;
      controller.abort();
      clear();
      if (catchUp) clearTimeout(catchUp);
      document.removeEventListener('visibilitychange', onVisible);
      offLive.forEach((off) => off());
    };
  }, [active, matchKey, intervalMs, repeat, ballsPerOver, format]);

  const { innings, commentary, events, overs, notes, figures, story, stamp, breaks } = extras;
  return { innings, commentary, events, overs, notes, figures: repeat ? figures : null, story, stamp, breaks, loaded, fetchedAt };
}

// The Worker holds a story for a few seconds, so the one asked for as an over ends can be the last over's.
const STORY_RETRY_MS = 6_000;
const MAX_STORY_RETRIES = 3;

/**
 * The match so far from whole innings, read when it is first shown and as each over, wicket or innings
 * ends (`stamp`). Null until the first read lands.
 */
export function useMatchStory(
  matchKey: string,
  { enabled, format, stamp }: { enabled: boolean; format: MatchFormat; stamp: string }
): MatchStory | null {
  const [read, setRead] = useState<{ key: string; story: MatchStory } | null>(null);
  const readRef = useRef(read);

  useEffect(() => {
    const held = readRef.current;
    if (!enabled || !stamp || (held?.key === matchKey && held.story.stamp === stamp)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;
    let waiting = false;
    const controller = new AbortController();
    const run = async () => {
      waiting = isHidden();
      if (waiting) return;
      const story = await getApiMatchStory(matchKey, { format, signal: controller.signal, again: retries > 0 }).catch(() => null);
      if (controller.signal.aborted) return;
      if (story) setRead((readRef.current = { key: matchKey, story }));
      if (story?.stamp === stamp || retries >= MAX_STORY_RETRIES) return;
      retries += 1;
      timer = setTimeout(run, STORY_RETRY_MS);
    };
    void run();
    const onVisible = () => {
      if (waiting) void run();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [enabled, matchKey, format, stamp]);

  return read?.key === matchKey ? read.story : null;
}

/** The held list when a merge changed nothing, so the state setter bails out. */
const merged = <T,>(prev: T[], next: T[]): T[] => (sameItems(prev, next) ? prev : next);

export interface UseApiCommentaryHistoryResult {
  balls: CommentaryBall[];
  overs: OverSummary[];
  notes: FeedNote[];
  /** Milestones and wickets that have scrolled out of the live poll's page. */
  events: MatchEvent[];
  /** A read is in flight — the first one, or a "load older". */
  loading: boolean;
  /** Every innings back to the first is held. */
  exhausted: boolean;
  /** Read the innings before the oldest held. No-op while one is running, or once exhausted. */
  loadMore: () => void;
}

/**
 * Deliveries the live view never carries: it goes back three overs. Reads the innings in play
 * whole (one request, `getApiInningsFeed`) when the tab opens and each earlier one on "load older";
 * the caller merges the live tail in by id.
 */
export function useApiCommentaryHistory(
  matchKey: string,
  options: { enabled?: boolean; inning: number | null; breaks?: number }
): UseApiCommentaryHistoryResult {
  const { enabled = true, inning, breaks = 0 } = options;

  const [balls, setBalls] = useState<CommentaryBall[]>([]);
  const [overs, setOvers] = useState<OverSummary[]>([]);
  const [notes, setNotes] = useState<FeedNote[]>([]);
  const [events, setEvents] = useState<MatchEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  // The innings the next read asks for; null until the first one has landed.
  const next = useRef<number | null>(null);
  // Guards the first read against an effect that re-runs, and both against a
  // second one starting while the first is still out.
  const inFlight = useRef(false);
  const started = useRef('');

  const read = useCallback(
    async (target: number) => {
      if (inFlight.current) return;
      inFlight.current = true;
      setLoading(true);
      // A read still out when the page moves to another match must not land on it.
      const current = () => started.current === matchKey;

      try {
        const feed = await getApiInningsFeed(matchKey, target);
        if (!current()) return;
        setBalls((prev) => mergeFeedItems(prev, feed.balls, Infinity));
        setOvers((prev) => mergeFeedItems(prev, feed.overs, Infinity));
        setNotes((prev) => mergeFeedItems(prev, feed.notes, Infinity));
        setEvents((prev) => mergeFeedItems(prev, feed.events, Infinity));
        // A Worker without the innings filter sends the whole match, first innings included.
        const reachedFirst = target <= 0 || feed.balls.some((b) => b.inning === 0);
        next.current = target - 1;
        if (reachedFirst) setExhausted(true);
      } catch {
        // A failed read leaves what is already held; the reader can ask again.
      } finally {
        if (current()) {
          inFlight.current = false;
          setLoading(false);
        }
      }
    },
    [matchKey]
  );

  useEffect(() => {
    if (!enabled || !matchKey || inning === null || started.current === matchKey) return;
    if (started.current) {
      setBalls([]);
      setOvers([]);
      setNotes([]);
      setEvents([]);
      setExhausted(false);
      inFlight.current = false;
    }
    next.current = null;
    started.current = matchKey;
    void read(inning);
  }, [enabled, matchKey, inning, read]);

  // The live view went on with balls missing in between: they are only in the whole innings.
  const mended = useRef(breaks);
  useEffect(() => {
    if (!enabled || inning === null || started.current !== matchKey || mended.current === breaks) return;
    mended.current = breaks;
    void read(inning);
  }, [enabled, matchKey, inning, breaks, read]);

  const loadMore = useCallback(() => {
    if (exhausted || inFlight.current || started.current !== matchKey) return;
    // Nothing landed yet: the first read failed, so ask for it again.
    const target = next.current ?? inning;
    if (target !== null && target >= 0) void read(target);
  }, [exhausted, read, inning, matchKey]);

  return { balls, overs, notes, events, loading, exhausted, loadMore };
}

/**
 * Both squads for a match, keyed by team f_key.
 *
 * Fetched once rather than polled, and kept out of `useApiMatchExtras` for the
 * same reason: a squad is announced, not scored. It changes when a team names
 * its XI — a day or two before the toss — and never once play starts, so
 * putting it on the 5s tick would be a third round trip every poll for a list
 * that is identical every time.
 *
 * Failures are swallowed, like the extras above: no squad simply means the
 * squad section is not shown.
 */
export function useApiMatchSquads(
  matchKey: string,
  options: { enabled?: boolean } = {}
): {
  squads: Record<string, SquadPlayer[]>;
  /** Squad players left out of each named XI. */
  bench: Record<string, SquadPlayer[]>;
  /** The forecast, the officials, the broadcasters and the ground's record. */
  conditions: MatchConditions | null;
  loaded: boolean;
} {
  const { enabled = true } = options;

  const [squads, setSquads] = useState<Record<string, SquadPlayer[]>>({});
  const [bench, setBench] = useState<Record<string, SquadPlayer[]>>({});
  const [conditions, setConditions] = useState<MatchConditions | null>(null);
  const [loaded, setLoaded] = useState(false);
  const keyRef = useRef(matchKey);

  useEffect(() => {
    if (!enabled || !matchKey) return;
    if (keyRef.current !== matchKey) {
      keyRef.current = matchKey;
      setSquads({});
      setBench({});
      setConditions(null);
      setLoaded(false);
    }

    let cancelled = false;
    const controller = new AbortController();

    getApiMatchInfo(matchKey, { signal: controller.signal })
      .then((next) => {
        if (cancelled || controller.signal.aborted) return;
        setSquads(next.squads);
        setBench(next.bench);
        setConditions(next.conditions);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [enabled, matchKey]);

  return { squads, bench, conditions, loaded };
}
