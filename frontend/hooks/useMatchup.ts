'use client';

import { useEffect, useState } from 'react';
import type { CommentaryBall, PlayerSeriesRecord } from '@/types';
import { getApiInningsFeed, getApiPlayerSeriesPage } from '@/lib/api';
import { MULTI_INNINGS, meetingFigures, sharedMatches, type MatchupCandidate, type Meeting } from '@/lib/matchup';

export type MatchupState =
  | { status: 'idle' }
  | { status: 'loading'; checked: number; total: number | null }
  | { status: 'ready'; meetings: Meeting[]; noBalls: MatchupCandidate[]; failed: number }
  | { status: 'error' };

type Held = MatchupState & { pair: string };

const PAGE_BATCH = 4;
// Lists reach back to 2010 (Babar's batting is ~35 pages); a ceiling for a runaway list, not a budget.
const MAX_PAGES = 60;
const FEED_WIDTH = 6;
const TTL_MS = 10 * 60_000;

const fresh = <T>(entry: { at: number; value: T } | undefined) =>
  entry && Date.now() - entry.at < TTL_MS ? entry.value : undefined;

const seriesReads = new Map<string, { at: number; value: Promise<PlayerSeriesRecord[]> }>();
// null: the match has no ball-by-ball feed at all.
const feedReads = new Map<string, { at: number; value: Promise<CommentaryBall[] | null> }>();
const results = new Map<string, { at: number; value: Extract<MatchupState, { status: 'ready' }> }>();

/** Every series in a player's batting or bowling list, newest first, read a few pages at a time. */
function allSeries(id: string, discipline: 'batting' | 'bowling'): Promise<PlayerSeriesRecord[]> {
  const key = `${id}|${discipline}`;
  const held = fresh(seriesReads.get(key));
  if (held) return held;
  const read = (async () => {
    const out: PlayerSeriesRecord[] = [];
    for (let start = 0; start < MAX_PAGES; start += PAGE_BATCH) {
      const pages = await Promise.all(
        Array.from({ length: PAGE_BATCH }, (_, i) =>
          getApiPlayerSeriesPage(id, { format: 0, discipline, page: start + i })
        )
      );
      const end = pages.findIndex((p) => !p.more);
      for (const p of end < 0 ? pages : pages.slice(0, end + 1)) out.push(...p.series);
      if (end >= 0) break;
    }
    return out;
  })();
  seriesReads.set(key, { at: Date.now(), value: read });
  read.catch(() => seriesReads.delete(key));
  return read;
}

function matchBalls(matchId: string): Promise<CommentaryBall[] | null> {
  const held = fresh(feedReads.get(matchId));
  if (held) return held;
  // No innings number: the whole match in one request, both sides' innings. Older feeds carry
  // balls without player keys, which can't be attributed either.
  const read = getApiInningsFeed(matchId, -1).then((feed) =>
    feed.balls.some((b) => b.batterId && b.bowlerId) ? feed.balls : null
  );
  feedReads.set(matchId, { at: Date.now(), value: read });
  read.catch(() => feedReads.delete(matchId));
  return read;
}

export function useMatchup(batterId: string | null, bowlerId: string | null, attempt: number): MatchupState {
  const pair = batterId && bowlerId ? `${batterId}|${bowlerId}` : '';
  const [held, setHeld] = useState<Held>({ status: 'idle', pair: '' });

  useEffect(() => {
    if (!batterId || !bowlerId) return;
    const done = fresh(results.get(pair));
    if (done) {
      setHeld({ ...done, pair });
      return;
    }

    let live = true;
    const setState = (s: MatchupState) => setHeld({ ...s, pair });
    setState({ status: 'loading', checked: 0, total: null });
    (async () => {
      const [batting, bowling] = await Promise.all([allSeries(batterId, 'batting'), allSeries(bowlerId, 'bowling')]);
      const candidates = sharedMatches(batting, bowling);
      if (live) setState({ status: 'loading', checked: 0, total: candidates.length });

      const meetings: Meeting[] = [];
      const noBalls: MatchupCandidate[] = [];
      let failed = 0;
      let checked = 0;
      let next = 0;
      // Stops starting reads once the pair changes; reads in flight finish into the shared cache.
      const worker = async () => {
        while (live && next < candidates.length) {
          const c = candidates[next++];
          try {
            const balls = await matchBalls(c.matchId);
            if (!balls) noBalls.push(c);
            else {
              const figures = meetingFigures(balls, batterId, bowlerId, MULTI_INNINGS.has(c.format));
              if (figures) meetings.push({ ...c, ...figures });
            }
          } catch {
            failed += 1;
          }
          checked += 1;
          if (live) setState({ status: 'loading', checked, total: candidates.length });
        }
      };
      await Promise.all(Array.from({ length: FEED_WIDTH }, worker));

      meetings.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
      const ready = { status: 'ready' as const, meetings, noBalls, failed };
      if (live && !failed) results.set(pair, { at: Date.now(), value: ready });
      if (live) setState(ready);
    })().catch(() => {
      if (live) setState({ status: 'error' });
    });

    return () => {
      live = false;
    };
  }, [batterId, bowlerId, pair, attempt]);

  // Until this pair's effect has run, the held state is another pair's.
  if (!pair) return { status: 'idle' };
  if (held.pair !== pair) return { status: 'loading', checked: 0, total: null };
  return held;
}
