'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InningsScore } from '@/types';
import { getApiScorecard } from '@/lib/api';
import { cardBehind } from '@/lib/liveScore';
import { DEFAULT_BALLS_PER_OVER } from '@/lib/overs';
import { IDLE_INTERVAL_MS, useApiMatches } from './useApiMatches';

const POLL_MS = 30_000;
// The first read can be answered with an old copy while the Worker fetches a new one; this one gets the new one.
const SECOND_READ_MS = 8_000;
// Both Form views ask for the same cards at once; one read serves every caller for a few seconds.
const SHARE_MS = 5_000;
const reads = new Map<string, { at: number; card: Promise<InningsScore[] | null> }>();

function readCard(id: string, ballsPerOver: number, fresh = false): Promise<InningsScore[] | null> {
  const now = Date.now();
  const key = `${id}|${ballsPerOver}`;
  const hit = reads.get(key);
  if (!fresh && hit && now - hit.at < SHARE_MS) return hit.card;
  const card = getApiScorecard(id, { ballsPerOver }).catch(() => null);
  reads.set(key, { at: now, card });
  return card;
}

type Cards = ReadonlyMap<string, InningsScore[]>;

/** Cards that arrived and moved on from what's held; a failed read or an older copy keeps the last good card. */
function merged(prev: Cards, got: ReadonlyArray<readonly [string, InningsScore[] | null]>, ballsPerOver: number): Cards {
  let next: Map<string, InningsScore[]> | null = null;
  for (const [id, card] of got) {
    const held = prev.get(id);
    if (!card?.length || (held && cardBehind(card, held, ballsPerOver))) continue;
    if (JSON.stringify(card) === JSON.stringify(held)) continue;
    next ??= new Map(prev);
    next.set(id, card);
  }
  return next ?? prev;
}

/**
 * Scorecards of `matchIds` (a player's or a series' recent matches): each read on opening and 8s later, then the
 * live ones every 30s while the page is open and once more as they finish, so the figures move with the match.
 */
export function useLiveCards(matchIds: readonly string[], ballsPerOver = DEFAULT_BALLS_PER_OVER): Cards {
  const wanted = [...new Set(matchIds)].sort().join(',');
  const { matches } = useApiMatches({ enabled: wanted !== '', intervalMs: IDLE_INTERVAL_MS });
  const live = useMemo(() => {
    const ids = new Set(wanted.split(','));
    return matches
      .filter((m) => m.status === 'LIVE' && ids.has(m.id))
      .map((m) => m.id)
      .sort()
      .join(',');
  }, [matches, wanted]);

  const [cards, setCards] = useState<Cards>(() => new Map());
  const read = useCallback(async (ids: string[], fresh = false) => {
    const got = await Promise.all(ids.map(async (id) => [id, await readCard(id, ballsPerOver, fresh)] as const));
    setCards((prev) => merged(prev, got, ballsPerOver));
  }, [ballsPerOver]);

  // A match that finished minutes ago can still be ahead of the player records.
  useEffect(() => {
    if (!wanted) return;
    const ids = wanted.split(',');
    void read(ids);
    const second = setTimeout(() => void read(ids), SECOND_READ_MS);
    return () => clearTimeout(second);
  }, [wanted, read]);

  const wasLive = useRef<string[]>([]);
  useEffect(() => {
    const ids = live ? live.split(',') : [];
    const ended = wasLive.current.filter((id) => !ids.includes(id));
    wasLive.current = ids;
    if (ended.length) {
      void read(ended, true);
      // Again shortly after: the first can fail, or be a copy cached before the last ball.
      setTimeout(() => void read(ended, true), POLL_MS);
    }
    if (!ids.length) return;

    let cancelled = false;
    let busy = false;
    let returned = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      if (busy) return;
      busy = true;
      clearTimeout(timer);
      if (document.visibilityState === 'visible') await read(ids);
      busy = false;
      if (!cancelled) timer = setTimeout(run, returned ? SECOND_READ_MS : POLL_MS);
      returned = false;
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      returned = true;
      void run();
    };
    void run();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [live, read]);

  return cards;
}
