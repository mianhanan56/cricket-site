'use client';

import { useState } from 'react';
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

  const bowling = period === 'all-time' ? BOWLING : BOWLING_YEAR;
  const columns = (kind === 'WICKETS' ? bowling : BATTING).filter((c) => c !== head);
  const [nextPage, setNextPage] = useState(2);

  const loadMore = async () => {
    setState('loading');
    try {
      const page = await getApiRecords(kind, format, nextPage, {}, period);
      setRows((prev) => [...prev, ...page.rows.filter((r) => !prev.some((p) => p.playerKey === r.playerKey))]);
      setHasMore(page.hasMore);
      setNextPage((n) => n + 1);
      setState('idle');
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
          <tbody>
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
        <button type="button" className={styles.more} onClick={loadMore} disabled={state === 'loading'}>
          {state === 'loading' ? 'Loading…' : state === 'failed' ? 'Couldn’t load — try again' : 'Load more'}
        </button>
      )}
    </>
  );
}
