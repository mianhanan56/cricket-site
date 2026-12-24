// The live hub over plain HTTP, for networks that block its WebSocket: the request goes through
// the site's own origin and the hub holds it until a topic moves, then answers with the
// socket's own frames.

import { withTimeout } from '../timeout';
import { isLiveFrame } from './frames';

const LONG_POLL_URL = '/api/worker/live';
// The hub answers within 25s even with nothing new; past this the request is lost.
const TIMEOUT_MS = 35_000;
// The hub reads the upstream every 2s at most, so asking sooner than this only repeats.
const MIN_GAP_MS = 1_000;
const MAX_RETRY_MS = 60_000;

interface Held {
  epoch: string;
  seq: number;
}

interface Host {
  topics(): string[];
  held(topic: string): Held | undefined;
  onFrames(frames: unknown[]): void;
  /** The hub restarted: nothing it delivered before still counts as live. */
  onRestart(): void;
  /** The route started or stopped delivering. */
  onChange(up: boolean): void;
}

/** The query for `topics`, naming the seq held for each one that came from the hub `epoch`. */
function longPollQuery(topics: string[], epoch: string, held: (topic: string) => Held | undefined): string {
  const items = topics.map((t) => {
    const last = held(t);
    return last && last.epoch === epoch ? `${t}@${last.seq}` : t;
  });
  return new URLSearchParams({ epoch, topics: items.join(',') }).toString();
}

export function createLongPoll(host: Host) {
  let request: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let up = false;
  let failures = 0;
  // Topics that have delivered on this run. Any other is asked for whole, since only a frame marks it live.
  const seen = new Set<string>();
  let epoch = '';

  const setUp = (next: boolean) => {
    if (up === next) return;
    up = next;
    if (!next) {
      seen.clear();
      epoch = '';
    }
    host.onChange(next);
  };

  const wait = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void ask(), ms);
  };

  async function ask(): Promise<void> {
    timer = null;
    const topics = host.topics();
    if (!topics.length) return stop();

    const mine = new AbortController();
    request = mine;
    const startedAt = Date.now();
    const query = longPollQuery(topics, epoch, (t) => (seen.has(t) ? host.held(t) : undefined));
    try {
      const res = await fetch(`${LONG_POLL_URL}?${query}`, { cache: 'no-store', signal: withTimeout(TIMEOUT_MS, mine.signal) });
      if (!res.ok) throw new Error(`live ${res.status}`);
      const { frames } = (await res.json()) as { frames?: unknown };
      if (request !== mine) return;
      if (!Array.isArray(frames)) throw new Error('live: no frames');
      failures = 0;
      setUp(true);
      const landed = frames.filter(isLiveFrame);
      if (landed.length && landed[0].epoch !== epoch) {
        if (epoch) host.onRestart();
        epoch = landed[0].epoch;
        seen.clear();
      }
      landed.forEach((f) => seen.add(f.topic));
      host.onFrames(frames);
      if (request === mine) wait(Math.max(0, MIN_GAP_MS - (Date.now() - startedAt)));
    } catch {
      if (request !== mine) return;
      failures += 1;
      setUp(false);
      wait(Math.min(MIN_GAP_MS * 2 ** failures, MAX_RETRY_MS) + Math.random() * 1_000);
    }
  }

  function stop(): void {
    running = false;
    failures = 0;
    if (timer) clearTimeout(timer);
    timer = null;
    const open = request;
    request = null;
    open?.abort();
    setUp(false);
  }

  return {
    start(): void {
      if (running) return;
      running = true;
      void ask();
    },
    stop,
    /** The topics changed: ask again now rather than when the open request ends. */
    refresh(): void {
      if (!running || failures) return;
      const open = request;
      request = null;
      open?.abort();
      // Topics subscribed in the same pass go out together.
      wait(0);
    },
    running: () => running,
    up: () => up,
  };
}
