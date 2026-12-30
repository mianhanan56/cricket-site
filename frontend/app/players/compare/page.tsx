import { pageMeta } from '@/lib/seo';
import { getRankings } from '@/lib/rankings';
import { rankedDirectory } from '@/lib/directory';
import { PageHeader } from '@/components/ui/Section';
import PlayerCompare from '@/components/player/compare/PlayerCompare';
import styles from '../players.module.scss';

export const metadata = pageMeta({
  title: 'Compare Players and Teams — Batters, Bowlers and Head-to-Head',
  description:
    'Compare two batters or two bowlers across Tests, ODIs and T20Is, pick a batter and a bowler to see every ball between them, or two teams for their record and leading players against each other.',
  path: '/players/compare',
});

export const revalidate = 3600;

// The mode, players and format are read from the URL in the browser (PlayerCompare); only the
// list of men's sides for the Teams search is rendered here.
export default async function ComparePlayersPage() {
  const { teams } = rankedDirectory(await getRankings());
  const men = teams
    .filter((t) => t.gender === 'MEN')
    .map(({ id, name, shortName, logo }) => ({ id, name, shortName, logo }));
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title="Compare players and teams" />
      <PlayerCompare teams={men} />
    </div>
  );
}
