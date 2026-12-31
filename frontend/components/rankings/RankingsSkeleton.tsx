import Skeleton, { stagger, staggerRows } from '../ui/Skeleton';
import { PageHeader } from '../ui/Section';
import rk from './RankingsView.module.scss';
import s from './RankingsSkeleton.module.scss';

const STEPS = [0, 1, 2];
const ROWS = Array.from({ length: 7 }, (_, i) => i);

export default function RankingsSkeleton() {
  return (
    <div className={`${rk.page} ${stagger}`} role="status" aria-busy="true" aria-label="Loading ICC rankings">
      <PageHeader
        titleAs="p"
        eyebrow="ICC rankings"
        title="Rankings"
        inline
        asideClassName={rk.toolbar}
        aside={
          <>
            <span className={rk.menus}>
              <Skeleton className={`${s.menu} ${s.menuSm}`} />
              <Skeleton className={`${s.menu} ${s.menuSm}`} />
              <Skeleton className={s.menu} />
            </span>
            <Skeleton className={s.sheetButton} />
          </>
        }
      />

      <div className={rk.board}>
        <ol className={rk.podium}>
          {STEPS.map((i) => (
            <li key={i} className={`${rk.step} ${s.inert}`} data-lead={i === 0 ? '' : undefined}>
              <div className={rk.stepTop}>
                <Skeleton className={i === 0 ? s.posLg : s.pos} />
                <Skeleton variant="circle" className={`${rk.stepCrest} ${i === 0 ? s.crestLg : s.crest}`} />
              </div>
              <div className={rk.stepBody}>
                <Skeleton variant="title" width="70" />
                <Skeleton variant="text" width="40" />
              </div>
              <div className={rk.stepFigures}>
                <Skeleton className={i === 0 ? s.ratingLg : s.rating} />
              </div>
              <Skeleton className={`${rk.stepBar} ${s.bar}`} />
            </li>
          ))}
        </ol>

        <div className={`${rk.table} ${s.inert}`}>
          <div className={staggerRows}>
            {ROWS.map((i) => (
              <div className={s.row} key={i}>
                <Skeleton variant="body" width="60" />
                <Skeleton variant="circle" className={s.crestSm} />
                <Skeleton variant="body" width={i % 3 === 0 ? '60' : i % 3 === 1 ? '80' : '50'} />
                <Skeleton variant="body" width="100" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
