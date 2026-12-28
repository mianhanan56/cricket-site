import { pageMeta } from '@/lib/seo';
import { rankingsMeta, rankingsPath, readRankingsQuery, type RankingsQuery } from '@/lib/rankingsPages';
import { RANKINGS_CATEGORY_KEYS, RANKINGS_FORMAT_KEYS, RANKINGS_GENDER_KEYS, RANKINGS_GROUP_KEYS } from '@/lib/tabs';
import RankingsPage from '@/components/rankings/RankingsPage';

// Reached by next.config.js `rankingsRewrites` from /rankings?group=…&format=…, which stays the URL
// shown and the canonical. One cached page per list instead of a render per visit.
export const revalidate = 3600;
export const dynamicParams = false;

type Params = Record<keyof RankingsQuery, string>;

export function generateStaticParams(): Params[] {
  return RANKINGS_GROUP_KEYS.flatMap((group) =>
    RANKINGS_FORMAT_KEYS.flatMap((format) =>
      RANKINGS_GENDER_KEYS.flatMap((gender) => RANKINGS_CATEGORY_KEYS.map((category) => ({ group, format, gender, category })))
    )
  );
}

export async function generateMetadata(props: { params: Promise<Params> }) {
  const query = readRankingsQuery(await props.params);
  return pageMeta({ ...rankingsMeta(query), path: rankingsPath(query) });
}

export default async function Page(props: { params: Promise<Params> }) {
  return <RankingsPage query={readRankingsQuery(await props.params)} />;
}
