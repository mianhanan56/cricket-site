import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getApiRecords } from '@/lib/api';
import { RECORD_FORMATS, RECORD_KINDS, RECORD_PERIODS, recordCells, recordFormatBySlug, recordKindBySlug, recordsPath } from '@/lib/records';
import { pageMeta } from '@/lib/seo';
import { breadcrumbs } from '@/lib/structuredData';
import JsonLd from '@/components/seo/JsonLd';
import PlayerPortrait from '@/components/player/PlayerPortrait';
import TeamBadge from '@/components/ui/TeamBadge';
import { PageHeader } from '@/components/ui/Section';
import RecordsTable from '@/components/records/RecordsTable';
import board from '@/components/stats/statBoard.module.scss';
import styles from './records.module.scss';

type Params = { format: string; type: string; period: string };

export function generateStaticParams() {
  return [];
}

// The Worker holds these lists for an hour.
export const revalidate = 3600;

function resolve(params: Params) {
  const format = recordFormatBySlug(params.format);
  const kind = recordKindBySlug(params.type);
  const period = (RECORD_PERIODS as readonly string[]).includes(params.period) ? params.period : null;
  return format && kind && period ? { format, kind, period } : null;
}

export async function generateMetadata(props: { params: Promise<Params> }) {
  const params = await props.params;
  const found = resolve(params);
  if (!found) return { title: 'Records' };
  const { format, kind } = found;
  const title = `${kind.label} in ${format.phrase}`;
  return pageMeta({
    title: `${title}, all-time`,
    description: `${title}, all-time: the leading players with matches, average and the rest of their record.`,
    path: recordsPath(format.slug, kind.slug, params.period),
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

  // Outages and empty answers throw to the error boundary; ISR keeps the last good page.
  const first = await getApiRecords(kind.kind, format.format, 1, { revalidate });
  const leader = first.rows[0];
  if (!leader) throw new Error(`records: empty ${format.slug}/${kind.slug}`);

  const title = `${kind.label} in ${format.phrase}`;
  const leaderCells = recordCells(leader);
  const spotlight = SPOTLIGHT[kind.kind === 'WICKETS' ? 'bowling' : 'batting'].filter((c) => c !== kind.head);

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
                href={recordsPath(f.slug, kind.slug, period)}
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
      </div>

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
        key={`${format.slug}/${kind.slug}`}
        kind={kind.kind}
        format={format.format}
        head={kind.head}
        label={`${title}, all-time`}
        initial={first}
      />
    </div>
  );
}
