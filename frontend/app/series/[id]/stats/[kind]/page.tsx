import { cache } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { SeriesStatKind } from '@/types';
import {
  SERIES_STAT_KINDS,
  getApiSeriesSchedule,
  getApiSeriesStatSource,
  rankTotals,
  seriesStatLabel,
  sourceTotals,
} from '../../../../../lib/api';
import StatBoard from '../../../../../components/stats/StatBoard';
import BackButton from '../../../../../components/ui/BackButton';
import { PageHeader } from '../../../../../components/ui/Section';
import styles from '../../../../../components/stats/statBoard.module.scss';
import { pageMeta } from '@/lib/seo';
import JsonLd from '@/components/seo/JsonLd';
import { breadcrumbs } from '@/lib/structuredData';

// No paths at build time: each is rendered on its first visit, then served from cache until it revalidates.
export function generateStaticParams() {
  return [];
}

// Aggregated from every scorecard in the series, so cached hard; StatBoard brings it up to date in the browser.
const REVALIDATE = 900;

const SLUGS: Record<string, SeriesStatKind> = {
  'most-runs': 'RUNS',
  'most-wickets': 'WICKETS',
  'highest-score': 'HIGHEST_SCORE',
  'best-figures': 'BEST_FIGURES',
  'most-sixes': 'SIXES',
  'most-fours': 'FOURS',
  'most-fifties': 'FIFTIES',
  'most-hundreds': 'HUNDREDS',
  'best-strike-rate': 'STRIKE_RATE',
  'best-economy': 'ECONOMY',
};

// Own keys only, or /stats/constructor finds one.
const kindOf = (slug: string): SeriesStatKind | undefined => (Object.hasOwn(SLUGS, slug) ? SLUGS[slug] : undefined);

// A page module may only export the page and its config, so the reverse map stays local.
const STAT_SLUGS = Object.fromEntries(Object.entries(SLUGS).map(([slug, kind]) => [kind, slug])) as Record<
  SeriesStatKind,
  string
>;

// cache(): generateMetadata and the page share one read per request.
const readSchedule = cache((id: string) => getApiSeriesSchedule(id, { revalidate: REVALIDATE }));

export async function generateMetadata(props: { params: Promise<{ id: string; kind: string }> }) {
  const params = await props.params;
  const kind = kindOf(params.kind);
  if (!kind) return { title: 'Series stats' };

  const series = await readSchedule(params.id).catch(() => null);
  const label = seriesStatLabel(kind);

  return pageMeta({
    title: series ? `${label} in ${series.name}` : label,
    description: series ? `${label} in ${series.name}: the leading ten, with innings, average and strike rate.` : undefined,
    path: `/series/${params.id}/stats/${params.kind}`,
  });
}

export default async function SeriesStatPage(props: { params: Promise<{ id: string; kind: string }> }) {
  const params = await props.params;
  const kind = kindOf(params.kind);
  if (!kind) notFound();

  // An unknown series reads back as null; an outage throws to the error boundary.
  const series = await readSchedule(params.id);
  if (!series) notFound();

  const source = await getApiSeriesStatSource(series.matches, { seriesId: params.id });
  const table = rankTotals(kind, sourceTotals(source));
  const over = series.status === 'COMPLETED' && !source.open.length;
  const label = seriesStatLabel(kind);

  return (
    <div className={styles.page}>
      <JsonLd data={breadcrumbs([{ name: 'Series', path: '/series' }, { name: series.name, path: `/series/${params.id}` }, { name: label, path: `/series/${params.id}/stats/${params.kind}` }])} />
      <BackButton fallback={`/series/${params.id}`} className={styles.back} />

      <PageHeader eyebrow={series.name} title={label} />

      <nav className={styles.switcher} aria-label="Other rankings">
        <div className={styles.switchGroup}>
          {SERIES_STAT_KINDS.map((other) => (
            <Link
              key={other}
              href={`/series/${params.id}/stats/${STAT_SLUGS[other]}`}
              className={`${styles.switch} ${other === kind ? styles.on : ''}`}
              aria-current={other === kind ? 'page' : undefined}
            >
              {seriesStatLabel(other)}
            </Link>
          ))}
        </div>
      </nav>

      <StatBoard
        key={params.id}
        series={{ id: params.id, name: series.name }}
        kind={kind}
        initial={table}
        source={over ? null : source}
      />
    </div>
  );
}
