import { notFound } from 'next/navigation';
import { hasRecords, recordFormatBySlug, recordKindBySlug, recordsPath, recordsTitle, recordTeamBySlug } from '@/lib/records';
import { pageMeta } from '@/lib/seo';
import RecordsView from '@/components/records/RecordsView';

type Params = { format: string; type: string; period: string; team: string };

export function generateStaticParams() {
  return [];
}

export const revalidate = 3600;

// Year lists can't be filtered by team, so only all-time has team pages.
function resolve(params: Params) {
  const format = recordFormatBySlug(params.format);
  const kind = recordKindBySlug(params.type);
  const team = recordTeamBySlug(params.team);
  if (!format || !kind || kind.yearOnly || !team || params.period !== 'all-time' || !hasRecords(team, format.slug)) return null;
  return { format, kind, team, period: 'all-time' as const };
}

export async function generateMetadata(props: { params: Promise<Params> }) {
  const found = resolve(await props.params);
  if (!found) return { title: 'Records' };
  const { format, kind, team, period } = found;
  return pageMeta({
    title: `${recordsTitle(kind, format, period, team)}, all-time`,
    description: `${kind.label} by ${team.name} players in ${format.phrase}, all-time: the leading players with matches, average and the rest of their record.`,
    path: recordsPath(format.slug, kind.slug, period, team.slug),
  });
}

export default async function TeamRecordsPage(props: { params: Promise<Params> }) {
  const found = resolve(await props.params);
  if (!found) notFound();
  return <RecordsView {...found} />;
}
