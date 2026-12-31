'use client';

import Link from 'next/link';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { useEffect, useMemo, useState } from 'react';
import type { Match } from '@/types';
import { formatInZone, readerZone, SERVER_ZONE } from '@/lib/datetime';
import { matchStateOf } from '@/lib/matchState';
import { addDays, dayKeyIn } from '@/lib/fixtureDays';
import TeamBadge from '../ui/TeamBadge';
import Countdown from '../live/Countdown';
import StateChip from '../live/StateChip';
import styles from './UpcomingRail.module.scss';
import { matchFormat } from '@/lib/seriesFormat';

function dayHeading(key: string, today: string, tomorrow: string): string {
  if (key === today) return 'Today';
  if (key === tomorrow) return 'Tomorrow';
  // `key` is already the reader's date; read it back in UTC, as noon UTC is tomorrow east of +12.
  return formatInZone(`${key}T12:00:00Z`, 'dayDate', 'UTC').replace(/\s\d{4}$/, '');
}

/** Upcoming fixtures on a time rail, grouped by the reader's own day. */
export default function UpcomingRail({
  matches,
  limit,
  timeline = false,
  inSeries = false,
  split,
  multiFormat = true,
}: {
  matches: Match[];
  limit?: number;
  /** Draw the time rail — the schedule views only. */
  timeline?: boolean;
  /** On the series' own page, where its name goes without saying. */
  inSeries?: boolean;
  /** Show whole days up to about this many matches; the rest open from a button. */
  split?: number;
  /** False when every match shares one format, so the per-row format chip says nothing. */
  multiFormat?: boolean;
}) {
  const [zone, setZone] = useState(SERVER_ZONE);
  useEffect(() => setZone(readerZone()), []);

  // Read every render and passed to the memo, so the headings move on at midnight even when the list doesn't.
  const now = new Date();
  const today = dayKeyIn(now, zone);
  const tomorrow = addDays(today, 1);

  const days = useMemo(() => {
    const list = [...matches]
      .sort((a, b) => +new Date(a.startTime) - +new Date(b.startTime))
      .slice(0, limit ?? matches.length);
    const groups = new Map<string, Match[]>();
    for (const m of list) {
      const k = dayKeyIn(m.startTime, zone);
      groups.set(k, [...(groups.get(k) ?? []), m]);
    }
    return [...groups.entries()].map(([key, items]) => ({
      key,
      heading: dayHeading(key, today, tomorrow),
      items,
    }));
  }, [matches, zone, limit, today, tomorrow]);

  // Cut between days, never inside one, so a day's heading shows once.
  let cut = days.length;
  if (split !== undefined) {
    let seen = 0;
    for (let i = 0; i < days.length; i++) {
      seen += days[i].items.length;
      if (seen >= split) {
        cut = i + 1;
        break;
      }
    }
  }
  const head = days.slice(0, cut);
  const rest = days.slice(cut);
  const restCount = rest.reduce((n, d) => n + d.items.length, 0);

  const renderDay = (day: (typeof days)[number]) => (
    <section key={day.key} className={styles.day} aria-label={day.heading}>
      <header className={styles.dayHead}>
        <h3 className={styles.dayTitle}>{day.heading}</h3>
        <span className={styles.dayCount}>
          {day.items.length} {day.items.length === 1 ? 'match' : 'matches'}
        </span>
      </header>
      <ol className={styles.list}>
        {day.items.map((m) => {
          const state = matchStateOf(m);
          return (
            <li key={m.id} className={styles.item}>
              <Link href={`/matches/${m.id}`} {...ON_INTENT} className={styles.link}>
                <span className={styles.time}>
                  <time dateTime={m.startTime} suppressHydrationWarning>
                    {formatInZone(m.startTime, 'time', zone)}
                  </time>
                  {m.status === 'UPCOMING' && (
                    <Countdown iso={m.startTime} className={styles.countdown} soonClassName={styles.soon} />
                  )}
                </span>
                <span className={styles.node} aria-hidden="true" />
                <span className={styles.body}>
                  <span className={styles.teams}>
                    <span className={`${styles.format} ${styles.lead}`}>{matchFormat(m)}</span>
                    <span className={styles.side}>
                      <TeamBadge name={m.homeTeam.name} shortName={m.homeTeam.shortName} logo={m.homeTeam.logo} size="sm" />
                      <span className={styles.code}>{m.homeTeam.shortName}</span>
                      <span className={styles.full}>{m.homeTeam.name}</span>
                    </span>
                    <span className={styles.vs}>vs</span>
                    <span className={styles.side}>
                      <TeamBadge name={m.awayTeam.name} shortName={m.awayTeam.shortName} logo={m.awayTeam.logo} size="sm" />
                      <span className={styles.code}>{m.awayTeam.shortName}</span>
                      <span className={styles.full}>{m.awayTeam.name}</span>
                    </span>
                  </span>
                  {!inSeries && (
                    <span className={styles.meta}>
                      <span className={`${styles.format} ${styles.trail}`}>{matchFormat(m)}</span>
                      <span className={styles.series}>{m.series.name}</span>
                    </span>
                  )}
                </span>
                {state.key !== 'UPCOMING' && <StateChip state={state} className={styles.state} />}
              </Link>
            </li>
          );
        })}
      </ol>
    </section>
  );

  return (
    <div className={`${styles.rail} ${timeline ? '' : styles.plain} ${inSeries ? styles.inSeries : ''} ${multiFormat ? '' : styles.oneFormat}`}>
      {head.map(renderDay)}
      {restCount > 0 && (
        <details className={styles.more}>
          <summary className={styles.moreSummary}>
            {restCount} more {restCount === 1 ? 'fixture' : 'fixtures'}
          </summary>
          <div className={styles.moreBody}>{rest.map(renderDay)}</div>
        </details>
      )}
    </div>
  );
}
