import { pageMeta } from '@/lib/seo';
import { PageHeader } from '@/components/ui/Section';
import PlayerCompare from '@/components/player/compare/PlayerCompare';
import styles from '../players.module.scss';

export const metadata = pageMeta({
  title: 'Batter vs Bowler — Head-to-Head Matchups',
  description: 'Pick a batter and a bowler to see every ball between them: runs, balls, dismissals and strike rate, match by match.',
  path: '/players/compare',
});

// Static: the players and format are read from the URL in the browser (PlayerCompare).
export default function ComparePlayersPage() {
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title="Batter vs bowler" />
      <PlayerCompare />
    </div>
  );
}
