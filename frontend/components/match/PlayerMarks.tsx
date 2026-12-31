import type { MatchSquads } from '@/types';
import styles from './PlayerMarks.module.scss';

export interface PlayerRoleMarks {
  captain: boolean;
  keeper: boolean;
}

export function roleMarksFrom(squads: MatchSquads | null): Map<string, PlayerRoleMarks> {
  const marks = new Map<string, PlayerRoleMarks>();
  for (const p of [...(squads?.home ?? []), ...(squads?.away ?? [])]) {
    if (p.isCaptain || p.role === 'WK') marks.set(p.id, { captain: !!p.isCaptain, keeper: p.role === 'WK' });
  }
  return marks;
}

// Phones get the scorecard's own shorthand, so a long name keeps its line.
function Mark({ className, long, short }: { className: string; long: string; short: string }) {
  return (
    <span className={`${styles.mark} ${className}`} title={long}>
      <span className={styles.long}>{long}</span>
      <span className={styles.short} aria-hidden="true">
        {short}
      </span>
    </span>
  );
}

export default function PlayerMarks({ captain, keeper }: Partial<PlayerRoleMarks>) {
  if (!captain && !keeper) return null;
  return (
    <span className={styles.marks}>
      {captain && <Mark className={styles.captain} long="Captain" short="C" />}
      {keeper && <Mark className={styles.keeper} long="Wicket-keeper" short="WK" />}
    </span>
  );
}
