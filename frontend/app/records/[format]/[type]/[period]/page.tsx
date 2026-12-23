import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getApiRecords, getRecordYears, type RecordPeriod } from '@/lib/api';
import {
  parsePeriod,
  RECORD_FORMATS,
  RECORD_KINDS,
  recordCells,
  recordFormatBySlug,
  recordKindBySlug,
  recordsPath,
  type RecordFormatSpec,
  type RecordKindSpec,
} from '@/lib/records';
import { pageMeta } from '@/lib/seo';
import { breadcrumbs } from '@/lib/structuredData';
import JsonLd from '@/components/seo/JsonLd';
import EmptyState from '@/components/ui/EmptyState';
import PlayerPortrait from '@/components/player/PlayerPortrait';
import TeamBadge from '@/components/ui/TeamBadge';
import { PageHeader } from '@/components/ui/Section';
import RecordsPeriod from '@/components/records/RecordsPeriod';
import RecordsTable from '@/components/records/RecordsTable';
import board from '@/components/stats/statBoard.module.scss';
import styles from './records.module.scss';

type Params = { format: string; type: string; period: string };

export function generateStaticParams() {
  return [];
}

// The Worker holds the all-time lists for an hour.
export const revalidate = 3600;

function resolve(params: Params) {
  const format = recordFormatBySlug(params.format);
  const kind = recordKindBySlug(params.type);
  const period = parsePeriod(params.period);
  return format && kind && period !== null ? { format, kind, period } : null;
}

const titleOf = (kind: RecordKindSpec, format: RecordFormatSpec, period: RecordPeriod) =>
  `${kind.label} in ${format.phrase}${period === 'all-time' ? '' : `, ${period}`}`;

export async function generateMetadata(props: { params: Promise<Params> }) {
  const params = await props.params;
  const found = resolve(params);
  if (!found) return { title: 'Records' };
  const { format, kind, period } = found;
  // The page itself throws when the years can't be read; here a title is enough.
  const years = period === 'all-time' ? null : await getRecordYears().catch(() => null);
  if (years && period !== 'all-time' && !years[format.format].includes(period)) return { title: 'Records' };
  const title = titleOf(kind, format, period);
  const when = period === 'all-time' ? 'all-time' : `in ${period}`;
  return pageMeta({
    title: period === 'all-time' ? `${title}, all-time` : title,
    description: `${kind.label} in ${format.phrase} ${when}: the leading players with matches, average and the rest of their record.`,
    path: recordsPath(format.slug, kind.slug, period),
  });
}

const SPOTLIGHT: Record<string, string[]> = {
  batting: ['Mat', 'Avg', 'SR', 'HS'],
  bowling: ['Mat', 'Avg', 'Econ', '5w'],
};

export default async function RecordsPage(props: { params: Promise<Params> }) {
  const params = await props.params;
  const found = resolve(params);
  if (!found) notFound();
  const { format, kind, period } = found;

  // A year page needs to know the year is built; an all-time page only loses its year picker.
  const years = await getRecordYears().catch((err: unknown) => {
    if (period !== 'all-time') throw err;
    return null;
  });
  if (period !== 'all-time' && !years?.[format.format].includes(period)) notFound();

  // Outages throw to the error boundary; ISR keeps the last good page. An empty all-time list is an
  // outage too, but a finished year can truly have none (no T20I hundreds in 2005).
  const first = await getApiRecords(kind.kind, format.format, 1, {}, period);
  const leader = first.rows[0];
  if (!leader && period === 'all-time') throw new Error(`records: empty ${format.slug}/${kind.slug}`);

  const title = titleOf(kind, format, period);
  const label = period === 'all-time' ? `${title}, all-time` : title;
  const leaderCells = leader ? recordCells(leader) : {};
  const spotlight = SPOTLIGHT[kind.kind === 'WICKETS' ? 'bowling' : 'batting'].filter((c) => c !== kind.head);
  // Another format may not have this year (no T20Is before 2005): its link goes to all-time.
  const periodFor = (f: RecordFormatSpec) => (period !== 'all-time' && years?.[f.format].includes(period) ? period : 'all-time');

  return (
    <div className={board.page}>
      <JsonLd
        data={breadcrumbs([
          { name: 'Records', path: recordsPath('all', 'most-runs') },
          { name: title, path: recordsPath(format.slug, kind.slug, period) },
        ])}
      />

      <PageHeader eyebrow="Records" title={title} />

      <div className={styles.filters}>
        <nav aria-label="Format">
          <div className={board.switchGroup}>
            {RECORD_FORMATS.map((f) => (
              <Link
                key={f.slug}
                href={recordsPath(f.slug, kind.slug, periodFor(f))}
                className={`${board.switch} ${f.slug === format.slug ? board.on : ''}`}
                aria-current={f.slug === format.slug ? 'page' : undefined}
              >
                {f.tab}
              </Link>
            ))}
          </div>
        </nav>
        <nav aria-label="Record type">
          <div className={board.switchGroup}>
            {RECORD_KINDS.map((k) => (
              <Link
                key={k.slug}
                href={recordsPath(format.slug, k.slug, period)}
                className={`${board.switch} ${k.slug === kind.slug ? board.on : ''}`}
                aria-current={k.slug === kind.slug ? 'page' : undefined}
              >
                {k.label}
              </Link>
            ))}
          </div>
        </nav>
        {years && years[format.format].length > 0 && (
          <div className={styles.period}>
            <RecordsPeriod format={format.slug} kind={kind.slug} period={String(period)} years={years[format.format]} />
          </div>
        )}
      </div>

      {leader ? (
        <>
          <Link href={`/players/${leader.playerKey}`} className={board.spotlight}>
            <span className={board.portrait}>
              <PlayerPortrait name={leader.playerName} src={leader.playerImage} />
            </span>
            <span className={board.spotMain}>
              <span className={board.spotLabel}>Leader</span>
              <span className={board.spotName}>{leader.playerName}</span>
              <span className={board.spotTeam}>
                <TeamBadge name={leader.team.name} shortName={leader.team.shortName} logo={leader.team.logo ?? null} size="xs" />
                {leader.team.name}
              </span>
            </span>
            <span className={board.spotValue}>
              <span className={board.spotNum}>{leader.value.toLocaleString('en-US')}</span>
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
            key={`${format.slug}/${kind.slug}/${period}`}
            kind={kind.kind}
            format={format.format}
            period={period}
            head={kind.head}
            label={label}
            initial={first}
          />
        </>
      ) : (
        <EmptyState
          title={`No ${kind.unit} in ${format.phrase} in ${period}`}
          action={{ label: 'All-time', href: recordsPath(format.slug, kind.slug) }}
        />
      )}
    </div>
  );
}
