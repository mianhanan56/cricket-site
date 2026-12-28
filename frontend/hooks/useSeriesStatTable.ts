'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MatchStatus, SeriesStatKind, SeriesStatTable } from '@/types';
import { cardTotals, countedMatches, getApiSeriesSchedule, rankTotals, seedNames, sumTotals, totalsBehind } from '@/lib/api';
import type { SeriesScheduleMatch, SeriesStatSource } from '@/lib/api';
import { DEFAULT_BALLS_PER_OVER, HUNDRED_BALLS_PER_OVER } from '@/lib/overs';
import { IDLE_INTERVAL_MS, useApiMatches } from './useApiMatches';
import { useLiveCards } from './useLiveCards';

const RETRIES = 3;
const RETRY_MS = 30_000;

/**
 * A series ranking kept current: the page is cached, so opening it re-reads every card that can
 * still change, once more 8s later, and the live ones every 30s. `source` is null once the series is settled.
 */
export function useSeriesStatTable(
  seriesId: string,
  kind: SeriesStatKind,
  initial: SeriesStatTable | null,
  source: SeriesStatSource | null
): SeriesStatTable | null {
  // Before any read below: the cards and schedule they ask for were named on the server.
  useState(() => seedNames(source?.names));
  const enabled = source !== null;
  const { matches: feed } = useApiMatches({ enabled, intervalMs: IDLE_INTERVAL_MS });
  const [schedule, setSchedule] = useState<SeriesScheduleMatch[] | null>(null);

  // The schedule lags the feed by up to five minutes. Kept once seen, since a finished match leaves the feed.
  const seen = useRef(new Map<string, MatchStatus>());
  const statuses = useMemo(() => {
    for (const m of feed) if (m.series.id === seriesId) seen.current.set(m.id, m.status);
    return new Map(seen.current);
  }, [feed, seriesId]);

  const known = useMemo(() => schedule ?? source?.open.map((o) => o.match) ?? [], [schedule, source]);
  const unlisted = [...statuses]
    .filter(([id, status]) => status === 'LIVE' && !known.some((m) => m.matchKey === id))
    .map(([id]) => id)
    .join(',');

  // On opening, on return to the tab, and when a match starts that the schedule in hand never listed.
  const answered = useRef(false);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let retries = RETRIES;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      clearTimeout(timer);
      getApiSeriesSchedule(seriesId)
        .then((next) => {
          if (stopped) return;
          answered.current = true;
          if (next) setSchedule(next.matches);
        })
        .catch(() => {
          if (!stopped && retries-- > 0) timer = setTimeout(read, RETRY_MS);
        });
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      retries = RETRIES;
      read();
    };
    if (!answered.current || unlisted) read();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [seriesId, enabled, unlisted]);

  const played = useMemo(() => {
    const settled = new Set(source?.settledIds);
    return countedMatches(known).flatMap((match) => {
      const id = match.matchKey;
      if (!id || settled.has(id)) return [];
      // Started if either says so: whichever still calls it upcoming is the older of the two.
      if (match.status === 'UPCOMING' && (statuses.get(id) ?? 'UPCOMING') === 'UPCOMING') return [];
      return [{ id, match }];
    });
  }, [known, source, statuses]);

  const hundred = played.some(({ match }) => match.format === 'HUNDRED');
  const cards = useLiveCards(
    useMemo(() => played.map(({ id }) => id), [played]),
    hundred ? HUNDRED_BALLS_PER_OVER : DEFAULT_BALLS_PER_OVER
  );

  return useMemo(() => {
    if (!source) return initial;
    const atRender = new Map(source.open.map((o) => [o.match.matchKey, o.totals]));
    const open = played.flatMap(({ id, match }) => {
      const card = cards.get(id);
      const rendered = atRender.get(id);
      const read = card && cardTotals(match, card);
      return (read && rendered && totalsBehind(read, rendered) ? rendered : read ?? rendered) ?? [];
    });
    return rankTotals(kind, sumTotals([source.settled, ...open]));
  }, [source, initial, kind, played, cards]);
}
