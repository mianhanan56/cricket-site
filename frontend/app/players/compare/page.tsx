import { pageMeta } from '@/lib/seo';
import { PageHeader } from '@/components/ui/Section';
import PlayerCompare from '@/components/player/compare/PlayerCompare';
import styles from '../players.module.scss';

export const metadata = pageMeta({
  title: 'Compare Players — Batters, Bowlers and Head-to-Head',
  description:
    'Compare two batters or two bowlers across Tests, ODIs and T20Is, or pick a batter and a bowler to see every ball between them.',
  path: '/players/compare',
});

// Static: the mode, players and format are read from the URL in the browser (PlayerCompare).
export default function ComparePlayersPage() {
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title="Compare players" />
      <PlayerCompare />
    </div>
  );
}
