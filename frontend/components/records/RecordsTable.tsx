'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { getApiRecords, type RecordFormat, type RecordKind, type RecordPage, type RecordPeriod } from '@/lib/api';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { RECORDS_LEAVE, recordCells } from '@/lib/records';
import TableScroll from '@/components/ui/TableScroll';
import TeamBadge from '@/components/ui/TeamBadge';
import board from '@/components/stats/statBoard.module.scss';
import styles from './RecordsTable.module.scss';

const BATTING = ['Mat', 'Inns', 'Runs', 'HS', 'Avg', 'SR', '100s', '50s', '4s', '6s'] as const;
const BOWLING = ['Mat', 'Wkts', 'Avg', 'Econ', 'SR', '5w'] as const;
// Year lists also carry each bowler's best innings.
const BOWLING_YEAR = [...BOWLING, 'BBI'] as const;
// Balls are unknown for most Test innings (see RecordInnings), so only one-day and T20 lists show them.
const HIGH_SCORES = ['Opponent', 'Balls', '4s', '6s', 'SR', 'Date'] as const;
const BEST_BOWLING = ['Opponent', 'Overs', 'Econ', 'Date'] as const;

function columnsFor(kind: RecordKind, format: RecordFormat, period: RecordPeriod): readonly string[] {
  if (kind === 'HIGH_SCORES' || kind === 'BEST_BOWLING') {
    if (format === 'all') return ['Opponent', 'Format', 'Date'];
    if (format === 'test') return ['Opponent', 'Date'];
    return kind === 'HIGH_SCORES' ? HIGH_SCORES : BEST_BOWLING;
  }
  if (kind === 'WICKETS') return period === 'all-time' ? BOWLING : BOWLING_YEAR;
  return BATTING;
}

// Loaded rows live only in this component, so Back from a player would drop them.
// They're kept per tab and put back only on a Back/Forward to this page, once.
let popped: { path: string; at: number } | null = null;
if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => (popped = { path: location.pathname, at: Date.now() }));
}

interface Saved {
  rows: RecordPage['rows'];
  hasMore: boolean;
  nextPage: number;
  y: number;
}

interface Props {
  kind: RecordKind;
  format: RecordFormat;
  period: RecordPeriod;
  teamKey?: string;
  /** Column head of the ranked figure, which is dropped from the supporting columns. */
  head: string;
  label: string;
  initial: RecordPage;
}

export default function RecordsTable({ kind, format, period, teamKey, head, label, initial }: Props) {
  const [rows, setRows] = useState(initial.rows);
  const [hasMore, setHasMore] = useState(initial.hasMore);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [nextPage, setNextPage] = useState(2);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [restoreY, setRestoreY] = useState<number | null>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const saveKey = `records:${format}:${kind}:${period}:${teamKey ?? 'all'}`;

  const columns = columnsFor(kind, format, period).filter((c) => c !== head);

  useEffect(() => {
    const back = popped?.path === location.pathname && Date.now() - popped.at < 5000;
    popped = null;
    let saved: Saved | null = null;
    try {
      if (back) saved = JSON.parse(sessionStorage.getItem(saveKey) ?? 'null') as Saved | null;
      sessionStorage.removeItem(saveKey);
    } catch {
      return;
    }
    if (!saved || saved.rows.length <= initial.rows.length) return;
    setRows(saved.rows);
    setHasMore(saved.hasMore);
    setNextPage(saved.nextPage);
    setRestoreY(saved.y);
  }, [saveKey, initial.rows.length]);

  // Once the restored rows are in the page; before, the scroll is clamped to the first ten.
  useEffect(() => {
    if (restoreY !== null) window.scrollTo(0, restoreY);
  }, [restoreY]);

  useEffect(() => {
    if (focusRow === null) return;
    const all = body.current?.rows;
    // Past the end when every row of the last page was a repeat.
    all?.[Math.min(focusRow, all.length - 1)]?.querySelector('a')?.focus();
    setFocusRow(null);
  }, [focusRow]);

  // Any way out (a player, the heading's menus, the nav) saves the list as it stands.
  const save = useRef(() => {});
  save.current = () => {
    if (rows.length <= initial.rows.length) return;
    try {
      sessionStorage.setItem(saveKey, JSON.stringify({ rows, hasMore, nextPage, y: window.scrollY } satisfies Saved));
    } catch {
      // Storage full or blocked: Back just shows the first page.
    }
  };
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('a[href]')) save.current();
    };
    const onLeave = () => save.current();
    document.addEventListener('click', onClick, true);
    window.addEventListener(RECORDS_LEAVE, onLeave);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener(RECORDS_LEAVE, onLeave);
    };
  }, []);

  const loadMore = async (e: React.MouseEvent<HTMLButtonElement>) => {
    if (state === 'loading') return;
    const hadFocus = document.activeElement === e.currentTarget;
    const from = rows.length;
    setState('loading');
    try {
      const page = await getApiRecords(kind, format, nextPage, {}, period, teamKey);
      setRows((prev) => [...prev, ...page.rows.filter((r) => !prev.some((p) => p.id === r.id))]);
      setHasMore(page.hasMore);
      setNextPage((n) => n + 1);
      setState('idle');
      // The button goes with the last page, and focus would fall to the top of the document.
      if (hadFocus && !page.hasMore) setFocusRow(from);
    } catch {
      setState('failed');
    }
  };

  return (
    <>
      <TableScroll className={board.tableWrap} label={label}>
        <table className={board.table}>
          <caption className={board.caption}>{label}</caption>
          <thead>
            <tr>
              <th scope="col" className={board.rankCol}>
                #
              </th>
              <th scope="col" className={board.playerCol}>
                Player
              </th>
              <th scope="col" className={board.leadCol}>
                {head}
              </th>
              {columns.map((c) => (
                <th scope="col" key={c}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body}>
            {rows.map((row) => {
              const cells = recordCells(row);
              return (
                <tr key={`${row.rank}-${row.id}`} data-lead={row.rank === 1 || undefined}>
                  <td className={board.rankCol}>{row.rank}</td>
                  <td className={board.playerCol}>
                    <Link {...ON_INTENT} href={`/players/${row.playerKey}`} className={board.player}>
                      <TeamBadge name={row.team.name} shortName={row.team.shortName} logo={row.team.logo ?? null} size="xs" />
                      <span className={board.playerName}>{row.playerName}</span>
                      <span className={board.playerTeam}>{row.team.shortName}</span>
                    </Link>
                  </td>
                  <td className={board.leadCol}>{row.figure}</td>
                  {columns.map((c) => (
                    <td key={c}>
                      {c === 'Opponent' && row.innings ? (
                        <Link {...ON_INTENT} href={`/matches/${row.innings.matchKey}`} className={styles.match}>
                          {cells[c]}
                        </Link>
                      ) : (
                        cells[c] ?? '—'
                      )}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>

      {hasMore && (
        <button type="button" className={styles.more} onClick={loadMore} aria-disabled={state === 'loading'}>
          {state === 'loading' ? 'Loading…' : state === 'failed' ? 'Couldn’t load — try again' : 'Load more'}
        </button>
      )}
    </>
  );
}
