import { PageHeader } from '@/components/ui/Section';
import { CompareSkeleton } from '@/components/player/compare/PlayerCompare';
import { COMPARE_TITLE } from '@/lib/compare';
import styles from '../players.module.scss';

export default function Loading() {
  return (
    <div className={styles.page}>
      <PageHeader eyebrow="Compare" title={COMPARE_TITLE} titleAs="p" />
      <CompareSkeleton />
    </div>
  );
}
