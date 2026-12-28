import type { RankingsQuery } from '@/lib/rankingsPages';
import { getRankings } from '@/lib/rankings';
import RankingsView from './RankingsView';

export default async function RankingsPage({ query }: { query: RankingsQuery }) {
  // Never throws, never empty: falls back to the bundled snapshot.
  const { data, teams, asOf } = await getRankings();
  return <RankingsView data={data} teams={teams} asOf={asOf} initial={query} />;
}
