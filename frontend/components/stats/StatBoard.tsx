'use client';

import Link from 'next/link';
import type { SeriesStatKind, SeriesStatRow, SeriesStatTable } from '@/types';
import type { SeriesStatSource } from '@/lib/api';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { useSeriesStatTable } from '@/hooks/useSeriesStatTable';
import PlayerPortrait from '../player/PlayerPortrait';
import EmptyState from '../ui/EmptyState';
import TableScroll from '../ui/TableScroll';
import TeamBadge from '../ui/TeamBadge';
import styles from './statBoard.module.scss';

/** The ranked figure's column, and the supporting column it would duplicate. */
const HEADLINE: Record<SeriesStatKind, { head: string; unit: string | null; replaces: string }> = {
  RUNS: { head: 'Runs', unit: 'runs', replaces: 'Runs' },
  WICKETS: { head: 'Wkts', unit: 'wickets', replaces: 'Wkts' },
  HIGHEST_SCORE: { head: 'HS', unit: null, replaces: 'HS' },
  BEST_FIGURES: { head: 'BBI', unit: null, replaces: 'BBI' },
  SIXES: { head: '6s', unit: 'sixes', replaces: '6s' },
  FOURS: { head: '4s', unit: 'fours', replaces: '4s' },
  FIFTIES: { head: '50s', unit: 'fifties', replaces: '50' },
  HUNDREDS: { head: '100s', unit: 'hundreds', replaces: '100' },
  STRIKE_RATE: { head: 'SR', unit: 'strike rate', replaces: 'SR' },
  ECONOMY: { head: 'Econ', unit: 'economy', replaces: 'Econ' },
};

const BATTING_COLUMNS = ['Runs', 'Mat', 'Inns', 'HS', 'Avg', 'SR', '100', '50', '4s', '6s'] as const;
const BOWLING_COLUMNS = ['Wkts', 'Mat', 'Inns', 'Ov', 'Runs', 'BBI', 'Avg', 'Econ', 'SR', '5w'] as const;

/** A figure, or an em dash where there is none — never a bare 0 standing in. */
const fig = (n: number | null, dp = 2): string => (n === null ? '—' : n.toFixed(dp));

function cellsFor(row: SeriesStatRow, discipline: SeriesStatTable['discipline']): string[] {
  const b = row.batting;
  const w = row.bowling;

  return discipline === 'BATTING'
    ? [
        String(b.runs),
        String(b.matches),
        String(b.innings),
        b.highest,
        fig(b.average),
        fig(b.strikeRate),
        String(b.hundreds),
        String(b.fifties),
        String(b.fours),
        String(b.sixes),
      ]
    : [
        String(w.wickets),
        String(w.matches),
        String(w.innings),
        w.overs.toFixed(1),
        String(w.runs),
        w.best,
        fig(w.average),
        fig(w.economy),
        fig(w.strikeRate, 1),
        String(w.fiveFors),
      ];
}

/** A series ranking: its leader, then the leading ten, both kept current while the page is open. */
export default function StatBoard({
  series,
  kind,
  initial,
  source,
}: {
  series: { id: string; name: string };
  kind: SeriesStatKind;
  initial: SeriesStatTable | null;
  /** Null once the series is over and its cards are final. */
  source: SeriesStatSource | null;
}) {
  const table = useSeriesStatTable(series.id, kind, initial, source);
  const leader = table?.rows[0];

  if (!table || !leader) {
    return (
      <EmptyState
        icon="rankings"
        title="Nothing to rank yet"
        action={{ label: 'Back to the series', href: `/series/${series.id}` }}
      />
    );
  }

  const headline = HEADLINE[kind];
  const columns: readonly string[] = table.discipline === 'BOWLING' ? BOWLING_COLUMNS : BATTING_COLUMNS;
  const keep = columns.map((c, i) => [c, i] as const).filter(([c]) => c !== headline.replaces);
  const leaderCells = cellsFor(leader, table.discipline);
  const spotlight = keep.filter(([c]) => ['Mat', 'Inns', 'Avg', 'SR', 'Econ', 'Runs', 'Wkts'].includes(c)).slice(0, 4);

  return (
    <>
      <Link href={`/players/${leader.playerKey}`} className={styles.spotlight}>
        <span className={styles.portrait}>
          <PlayerPortrait name={leader.playerName} src={leader.playerImage} />
        </span>

        <span className={styles.spotMain}>
          <span className={styles.spotLabel}>Leader</span>
          <span className={styles.spotName}>{leader.playerName}</span>
          <span className={styles.spotTeam}>
            <TeamBadge name={leader.team.name} shortName={leader.team.shortName} logo={leader.team.logo} size="xs" />
            {leader.team.name}
          </span>
        </span>

        <span className={styles.spotValue}>
          <span className={styles.spotNum}>{leader.value}</span>
          {headline.unit && <span className={styles.spotUnit}>{headline.unit}</span>}
        </span>

        {spotlight.length > 0 && (
          <span className={styles.spotStats}>
            {spotlight.map(([c, i]) => (
              <span key={c} className={styles.spotStat}>
                <span className={styles.spotStatLabel}>{c}</span>
                <span className={styles.spotStatNum}>{leaderCells[i]}</span>
              </span>
            ))}
          </span>
        )}
      </Link>

      <TableScroll className={styles.tableWrap} label={`${table.label} in ${series.name}`}>
        <table className={styles.table}>
          <caption className={styles.caption}>
            {table.label} in {series.name}: top {table.rows.length}, from {table.matchesCounted}{' '}
            {table.matchesCounted === 1 ? 'scorecard' : 'scorecards'}
            {table.qualifier ? `, minimum ${table.qualifier}` : ''}
          </caption>

          <thead>
            <tr>
              <th scope="col" className={styles.rankCol}>
                #
              </th>
              <th scope="col" className={styles.playerCol}>
                Player
              </th>
              <th scope="col" className={styles.leadCol}>
                {headline.head}
              </th>
              {keep.map(([c]) => (
                <th scope="col" key={c}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {table.rows.map((row) => {
              const cells = cellsFor(row, table.discipline);
              return (
                <tr key={row.playerKey} data-lead={row.rank === 1 || undefined}>
                  <td className={styles.rankCol}>{row.rank}</td>
                  <td className={styles.playerCol}>
                    <Link {...ON_INTENT} href={`/players/${row.playerKey}`} className={styles.player}>
                      <TeamBadge name={row.team.name} shortName={row.team.shortName} logo={row.team.logo} size="xs" />
                      <span className={styles.playerName}>{row.playerName}</span>
                      <span className={styles.playerTeam}>{row.team.shortName}</span>
                    </Link>
                  </td>
                  <td className={styles.leadCol}>{row.value}</td>
                  {keep.map(([c, i]) => (
                    <td key={c}>{cells[i]}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
    </>
  );
}
