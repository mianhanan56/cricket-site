'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SeriesLeaders } from '@/types';
import { getApiSeriesLeaders, leadersBehind } from '@/lib/api';
import { IDLE_INTERVAL_MS, useApiMatches } from './useApiMatches';

// Just past the 30s the answer is cached for, or every other poll would get the same one back.
const POLL_MS = 31_000;
// The first read can be answered with an old copy while the Worker fetches a new one; this one gets the new one.
const SECOND_READ_MS = 8_000;
// The Worker holds the leaders for 30s, so the first read after a finish can miss the last balls.
const READS_AFTER_FINISH = 3;
// Lower figures are a correction, or the tour's next format, and not an old copy once the second read
// repeats them or this many reads running are down.
const ACCEPT_AFTER = 3;

type ReadKind = 'first' | 'second' | 'poll';

// The header figures and the Stats board each hold the leaders, on the same clock: one read serves both.
const reading = new Map<string, Promise<SeriesLeaders | null>>();
function readShared(seriesId: string, again: boolean): Promise<SeriesLeaders | null> {
  const key = `${seriesId}|${again}`;
  let read = reading.get(key);
  if (!read) {
    read = getApiSeriesLeaders(seriesId, { again }).finally(() => reading.delete(key));
    reading.set(key, read);
  }
  return read;
}

const holding = (seriesId: string, leaders: SeriesLeaders | null) => ({
  seriesId,
  leaders,
  refused: null as SeriesLeaders | null,
  lower: 0,
});

const sameFigures = (a: SeriesLeaders, b: SeriesLeaders) => !leadersBehind(a, b) && !leadersBehind(b, a);

/**
 * The series' leaders: re-read when shown (`enabled`) and on return to the tab, again 8s later, then
 * every 31s while any of the series' matches is live, and for a few reads after it finishes.
 */
export function useSeriesLeaders(
  seriesId: string,
  initial: SeriesLeaders | null,
  enabled = true
): SeriesLeaders | null {
  const [leaders, setLeaders] = useState(initial);
  const { matches } = useApiMatches({ enabled, intervalMs: IDLE_INTERVAL_MS });
  const live = useRef(false);
  live.current = matches.some((m) => m.series.id === seriesId && m.status === 'LIVE');

  const held = useRef(holding(seriesId, initial));
  const take = useCallback((next: SeriesLeaders, kind: ReadKind = 'first') => {
    const now = held.current;
    if (now.leaders && leadersBehind(next, now.leaders)) {
      const repeated = kind === 'second' && now.refused !== null && sameFigures(next, now.refused);
      now.refused = next;
      // A first read can be the browser's own saved copy, so it is no evidence.
      if (kind !== 'first') now.lower += 1;
      if (!repeated && now.lower < ACCEPT_AFTER) return;
    }
    held.current = holding(now.seriesId, next);
    setLeaders(next);
  }, []);

  useEffect(() => {
    if (held.current.seriesId !== seriesId) {
      held.current = holding(seriesId, initial);
      setLeaders(initial);
    } else if (initial) take(initial);
  }, [seriesId, initial, take]);

  useEffect(() => {
    if (!enabled || !seriesId) return;
    let controller: AbortController | null = null;
    let second: number | undefined;
    let left = 0;
    const read = (kind: ReadKind) => {
      if (document.visibilityState !== 'visible') return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      readShared(seriesId, kind === 'second')
        .then((next) => !signal.aborted && next && take(next, kind))
        .catch(() => {});
    };
    const open = () => {
      window.clearTimeout(second);
      read('first');
      second = window.setTimeout(() => read('second'), SECOND_READ_MS);
    };
    open();
    const timer = window.setInterval(() => {
      if (live.current) left = READS_AFTER_FINISH;
      else if (left-- <= 0) return;
      read('poll');
    }, POLL_MS);
    document.addEventListener('visibilitychange', open);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(second);
      document.removeEventListener('visibilitychange', open);
      controller?.abort();
    };
  }, [seriesId, enabled, take]);

  return leaders;
}
