import { PageHeader } from '@/components/ui/Section';
import { CompareSkeleton } from '@/components/player/compare/PlayerCompare';
import styles from '../players.module.scss';

export default function Loading() {
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title="Compare players and teams" titleAs="p" />
      <CompareSkeleton />
    </div>
  );
}
