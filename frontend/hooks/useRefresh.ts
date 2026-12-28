'use client';

import { useEffect, useMemo, useRef } from 'react';
import { IDLE_INTERVAL_MS, useApiMatches } from './useApiMatches';

const POLL_MS = 60_000;
// The first read can be answered with an old copy while the Worker fetches a new one; this one gets the new one.
const SECOND_READ_MS = 8_000;

/**
 * Keeps a cached page's data current: `read` runs on opening and on return to the tab, again 8s
 * later (`again`), and every minute while any of `matchIds` is live. A new `key` counts as opening.
 */
export function useRefresh(read: (again: boolean) => void, matchIds: readonly string[], key = '') {
  const { matches } = useApiMatches({ enabled: matchIds.length > 0, intervalMs: IDLE_INTERVAL_MS });
  const live = useMemo(() => matches.some((m) => m.status === 'LIVE' && matchIds.includes(m.id)), [matches, matchIds]);
  const latest = useRef(read);
  latest.current = read;

  useEffect(() => {
    let second: number | undefined;
    const open = () => {
      window.clearTimeout(second);
      if (document.visibilityState !== 'visible') return;
      latest.current(false);
      second = window.setTimeout(() => latest.current(true), SECOND_READ_MS);
    };
    open();
    document.addEventListener('visibilitychange', open);
    return () => {
      window.clearTimeout(second);
      document.removeEventListener('visibilitychange', open);
    };
  }, [key]);

  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => document.visibilityState === 'visible' && latest.current(false), POLL_MS);
    return () => window.clearInterval(timer);
  }, [live]);
}
