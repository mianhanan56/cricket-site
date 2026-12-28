import { notFound } from 'next/navigation';
import { getRecordYears } from '@/lib/api';
import { parsePeriod, recordFormatBySlug, recordKindBySlug, recordsPath, recordsTitle } from '@/lib/records';
import { pageMeta } from '@/lib/seo';
import RecordsView from '@/components/records/RecordsView';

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

export async function generateMetadata(props: { params: Promise<Params> }) {
  const params = await props.params;
  const found = resolve(params);
  if (!found) return { title: 'Records' };
  const { format, kind, period } = found;
  // The page itself throws when the years can't be read; here a title is enough.
  const years = period === 'all-time' ? null : await getRecordYears().catch(() => null);
  if (years && period !== 'all-time' && !years[format.format].includes(period)) return { title: 'Records' };
  const title = recordsTitle(kind, format, period);
  const when = period === 'all-time' ? 'all-time' : `in ${period}`;
  return pageMeta({
    title: period === 'all-time' ? `${title}, all-time` : title,
    description: kind.yearOnly
      ? `${kind.label} in ${format.phrase} ${when}: the top innings with opponent, date and scorecard.`
      : `${kind.label} in ${format.phrase} ${when}: the leading players with matches, average and the rest of their record.`,
    path: recordsPath(format.slug, kind.slug, period),
  });
}

export default async function RecordsPage(props: { params: Promise<Params> }) {
  const found = resolve(await props.params);
  if (!found) notFound();
  return <RecordsView {...found} />;
}
