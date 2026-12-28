import { pageMeta } from '@/lib/seo';
import { RANKINGS_DEFAULTS, rankingsMeta, rankingsPath } from '@/lib/rankingsPages';
import RankingsPage from '../../components/rankings/RankingsPage';

// Matches the Worker's edge TTL on the ranking routes.
export const revalidate = 3600;

export const metadata = pageMeta({ ...rankingsMeta(RANKINGS_DEFAULTS), path: rankingsPath(RANKINGS_DEFAULTS) });

// The default list. A URL naming another is rewritten to its own cached page (next.config.js
// `rankingsRewrites`), so each list keeps its title and HTML without a render per visit.
export default function Page() {
  return <RankingsPage query={RANKINGS_DEFAULTS} />;
}
