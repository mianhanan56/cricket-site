import Skeleton, { stagger } from '@/components/ui/Skeleton';
import { PageHeader } from '@/components/ui/Section';
import dir from '@/components/player/PlayersDirectory.module.scss';
import styles from './players.module.scss';

const ROWS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

export default function Loading() {
  return (
    <div className={styles.page} role="status" aria-busy="true" aria-label="Loading players">
      <PageHeader
        titleAs="p"
        title="Men's Ranked Players"
        inline
        asideClassName={dir.toolbar}
        aside={
          <>
            <span className={dir.menus}>
              <Skeleton className={styles.skMenu} />
              <Skeleton className={styles.skMenu} />
              <Skeleton className={styles.skMenu} />
            </span>
            <Skeleton className={styles.skSheet} />
          </>
        }
      />
      <div className={dir.root}>
        <Skeleton className={styles.skSearch} />
        <div className={dir.sections}>
          <div>
            <Skeleton variant="title" className={styles.skSectionTitle} />
            <div className={`${dir.panel} ${stagger}`}>
              {ROWS.map((i) => (
                <div key={i} className={dir.row}>
                  <Skeleton className={styles.skRank} />
                  <Skeleton variant="circle" className={`${dir.crest} ${styles.skCrest}`} />
                  <Skeleton variant="body" width="70" className={styles.skName} />
                  <Skeleton variant="body" className={styles.skRating} />
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
