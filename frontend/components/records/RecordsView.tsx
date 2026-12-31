import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getApiRecords, getRecordYears, type RecordPeriod } from '@/lib/api';
import {
  hasAllTime,
  recordCells,
  recordsPath,
  recordsTitle,
  type RecordFormatSpec,
  type RecordKindSpec,
  type RecordTeam,
} from '@/lib/records';
import { breadcrumbs } from '@/lib/structuredData';
import JsonLd from '@/components/seo/JsonLd';
import EmptyState from '@/components/ui/EmptyState';
import PlayerPortrait from '@/components/player/PlayerPortrait';
import TeamBadge from '@/components/ui/TeamBadge';
import board from '@/components/stats/statBoard.module.scss';
import RecordsHeader from './RecordsHeader';
import RecordsTable from './RecordsTable';
import styles from './RecordsView.module.scss';

export interface RecordsQuery {
  format: RecordFormatSpec;
  kind: RecordKindSpec;
  period: RecordPeriod;
  team?: RecordTeam | null;
}

const SPOTLIGHT: Record<string, string[]> = {
  batting: ['Mat', 'Avg', 'SR', 'HS'],
  bowling: ['Mat', 'Avg', 'Econ', '5w'],
  innings: ['Opponent', 'Date'],
};

/** One list: all-time or a year for everyone, or all-time for one team. */
export default async function RecordsView({ format, kind, period, team = null }: RecordsQuery) {
  // A year page needs to know the year is built; an all-time page only loses its year picker,
  // except T20's, which exists only once the Worker has built it.
  const years = await getRecordYears().catch((err: unknown) => {
    if (period !== 'all-time' || kind.yearOnly || format.format === 't20') throw err;
    return null;
  });
  if (period !== 'all-time' && !years?.[format.format].includes(period)) notFound();

  if (period === 'all-time' && (kind.yearOnly || !hasAllTime(years, format.format))) {
    const newest = years?.[format.format][0];
    if (!newest) notFound();
    redirect(recordsPath(format.slug, kind.slug, newest));
  }

  // Outages throw to the error boundary; ISR keeps the last good page. An empty all-time list is an
  // outage too, but a finished year or a team can truly have none (no T20I hundreds in 2005).
  const first = await getApiRecords(kind.kind, format.format, 1, {}, period, team?.key);
  const leader = first.rows[0];
  if (!leader && period === 'all-time' && !team) throw new Error(`records: empty ${format.slug}/${kind.slug}`);

  const title = recordsTitle(kind, format, period, team);
  const label = period === 'all-time' ? `${title}, all-time` : title;
  const leaderCells = leader ? recordCells(leader) : {};
  const spotlight = SPOTLIGHT[kind.yearOnly ? 'innings' : kind.kind === 'WICKETS' ? 'bowling' : 'batting'].filter((c) => c !== kind.head);

  return (
    <div className={styles.page}>
      <JsonLd
        data={breadcrumbs([
          { name: 'Records', path: recordsPath('all', 'most-runs') },
          { name: title, path: recordsPath(format.slug, kind.slug, period, team?.slug) },
        ])}
      />

      <RecordsHeader title={title} kind={kind.slug} format={format.slug} period={String(period)} team={team?.slug ?? 'all'} years={years} />

      {leader ? (
        <>
          <Link href={`/players/${leader.playerKey}`} className={board.spotlight}>
            <span className={board.portrait}>
              <PlayerPortrait name={leader.playerName} src={leader.playerImage} />
            </span>
            <span className={board.spotMain}>
              <span className={board.spotLabel}>{kind.kind === 'HIGH_SCORES' ? 'Top score' : kind.kind === 'BEST_BOWLING' ? 'Best figures' : 'Leader'}</span>
              <span className={board.spotName}>{leader.playerName}</span>
              <span className={board.spotTeam}>
                <TeamBadge name={leader.team.name} shortName={leader.team.shortName} logo={leader.team.logo ?? null} size="xs" />
                {leader.team.name}
              </span>
            </span>
            <span className={board.spotValue}>
              <span className={board.spotNum}>{leader.figure}</span>
              <span className={board.spotUnit}>{kind.unit}</span>
            </span>
            <span className={board.spotStats}>
              {spotlight.map((c) => (
                <span key={c} className={board.spotStat}>
                  <span className={board.spotStatLabel}>{c}</span>
                  <span className={board.spotStatNum}>{leaderCells[c] ?? '—'}</span>
                </span>
              ))}
            </span>
          </Link>

          <RecordsTable
            key={`${format.slug}/${kind.slug}/${period}/${team?.slug ?? ''}`}
            kind={kind.kind}
            format={format.format}
            period={period}
            teamKey={team?.key}
            head={kind.head}
            label={label}
            initial={first}
          />
        </>
      ) : (
        <EmptyState
          title={team ? `No ${kind.unit} by ${team.name} players in ${format.phrase}` : `No ${kind.yearOnly ? 'innings' : kind.unit} in ${format.phrase} in ${period}`}
          action={{ label: team ? 'All teams' : 'All-time', href: recordsPath(format.slug, kind.slug) }}
        />
      )}
    </div>
  );
}
