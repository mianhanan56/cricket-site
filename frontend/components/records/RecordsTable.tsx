'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { getApiRecords, type RecordFormat, type RecordKind, type RecordPage, type RecordPeriod } from '@/lib/api';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { recordCells, whole } from '@/lib/records';
import TableScroll from '@/components/ui/TableScroll';
import TeamBadge from '@/components/ui/TeamBadge';
import board from '@/components/stats/statBoard.module.scss';
import styles from './RecordsTable.module.scss';

const BATTING = ['Mat', 'Inns', 'Runs', 'HS', 'Avg', 'SR', '100s', '50s', '4s', '6s'] as const;
const BOWLING = ['Mat', 'Wkts', 'Avg', 'Econ', 'SR', '5w'] as const;
// Year lists also carry each bowler's best innings.
const BOWLING_YEAR = [...BOWLING, 'BBI'] as const;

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
  /** Column head of the ranked figure, which is dropped from the supporting columns. */
  head: string;
  label: string;
  initial: RecordPage;
}

export default function RecordsTable({ kind, format, period, head, label, initial }: Props) {
  const [rows, setRows] = useState(initial.rows);
  const [hasMore, setHasMore] = useState(initial.hasMore);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [nextPage, setNextPage] = useState(2);
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const [restoreY, setRestoreY] = useState<number | null>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const saveKey = `records:${format}:${kind}:${period}`;

  const bowling = period === 'all-time' ? BOWLING : BOWLING_YEAR;
  const columns = (kind === 'WICKETS' ? bowling : BATTING).filter((c) => c !== head);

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

  // Any link out (a player, the switches, the header) saves the list as it stands.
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
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);

  const loadMore = async (e: React.MouseEvent<HTMLButtonElement>) => {
    if (state === 'loading') return;
    const hadFocus = document.activeElement === e.currentTarget;
    const from = rows.length;
    setState('loading');
    try {
      const page = await getApiRecords(kind, format, nextPage, {}, period);
      setRows((prev) => [...prev, ...page.rows.filter((r) => !prev.some((p) => p.playerKey === r.playerKey))]);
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
                <tr key={`${row.rank}-${row.playerKey}`} data-lead={row.rank === 1 || undefined}>
                  <td className={board.rankCol}>{row.rank}</td>
                  <td className={board.playerCol}>
                    <Link {...ON_INTENT} href={`/players/${row.playerKey}`} className={board.player}>
                      <TeamBadge name={row.team.name} shortName={row.team.shortName} logo={row.team.logo ?? null} size="xs" />
                      <span className={board.playerName}>{row.playerName}</span>
                      <span className={board.playerTeam}>{row.team.shortName}</span>
                    </Link>
                  </td>
                  <td className={board.leadCol}>{whole(row.value)}</td>
                  {columns.map((c) => (
                    <td key={c}>{cells[c] ?? '—'}</td>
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
