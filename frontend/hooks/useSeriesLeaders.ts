'use client';

import { useEffect, useRef, useState } from 'react';
import type { SeriesLeaders } from '@/types';
import { getApiSeriesLeaders } from '@/lib/api';
import { IDLE_INTERVAL_MS, useApiMatches } from './useApiMatches';

const POLL_MS = 30_000;
// The Worker holds the leaders for 30s, so the first read after a finish can miss the last balls.
const READS_AFTER_FINISH = 3;

/**
 * The series' leaders: re-read when shown (`enabled`) and on return to the tab, then every 30s
 * while any of the series' matches is live, and for a few reads after it finishes.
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

  useEffect(() => setLeaders(initial), [initial]);

  useEffect(() => {
    if (!enabled || !seriesId) return;
    let controller: AbortController | null = null;
    let left = 0;
    const read = () => {
      if (document.visibilityState !== 'visible') return;
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      getApiSeriesLeaders(seriesId, { signal })
        .then((next) => !signal.aborted && next && setLeaders(next))
        .catch(() => {});
    };
    read();
    const timer = window.setInterval(() => {
      if (live.current) left = READS_AFTER_FINISH;
      else if (left-- <= 0) return;
      read();
    }, POLL_MS);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
      controller?.abort();
    };
  }, [seriesId, enabled]);

  return leaders;
}
