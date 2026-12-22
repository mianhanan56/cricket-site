import { PageHeader } from '@/components/ui/Section';
import { CompareSkeleton } from '@/components/player/compare/PlayerCompare';
import styles from '../players.module.scss';

export default function Loading() {
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title="Batter vs bowler" titleAs="p" />
      <CompareSkeleton />
    </div>
  );
}
