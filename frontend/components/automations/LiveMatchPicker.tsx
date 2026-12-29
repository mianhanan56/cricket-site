'use client';

import type { Match, Team } from '@/types';
import { useApiMatches } from '@/hooks/useApiMatches';
import { formatTeamScore, inningsFor } from '@/lib/innings';
import { isLiveNow } from '@/lib/matchState';
import { matchFormat } from '@/lib/seriesFormat';
import TeamBadge from '../ui/TeamBadge';
import Skeleton from '../ui/Skeleton';
import Icon from '../ui/Icon';
import { MAX_PICKS } from '@/lib/automations';
import type { PickedEntity } from './EntityPicker';
import styles from './LiveMatchPicker.module.scss';

const matchName = (m: Match) => `${m.homeTeam.name} vs ${m.awayTeam.name}`;

function Side({ match, team }: { match: Match; team: Team }) {
  return (
    <span className={styles.side}>
      <TeamBadge name={team.name} shortName={team.shortName} logo={team.logo} size="xs" />
      <span className={styles.name}>{team.name}</span>
      <span className={styles.score}>{formatTeamScore(inningsFor(match, team), match.format === 'TEST')}</span>
    </span>
  );
}

/** The matches on now; pick several. */
export default function LiveMatchPicker({
  value,
  onChange,
}: {
  value: PickedEntity[];
  onChange: (next: PickedEntity[]) => void;
}) {
  const { matches, isLoading } = useApiMatches({ intervalMs: 30_000 });
  const live = matches.filter(isLiveNow);
  // An alert being edited can outlive its matches; keep them on screen as picks.
  const gone = value.filter((v) => !live.some((m) => m.id === v.id));
  const full = value.length >= MAX_PICKS;
  const drop = (id: string) => onChange(value.filter((v) => v.id !== id));

  if (isLoading) {
    return (
      <div className={styles.grid} role="status" aria-label="Loading live matches">
        <Skeleton className={styles.placeholder} />
        <Skeleton className={styles.placeholder} />
      </div>
    );
  }

  if (!live.length && !gone.length) {
    return (
      <p className={styles.none}>
        <Icon name="live" size={17} />
        No matches are live right now.
      </p>
    );
  }

  return (
    <div className={styles.grid} role="group" aria-label="Live matches">
      {gone.map((g) => (
        <button key={g.id} type="button" aria-pressed="true" className={`${styles.card} ${styles.on}`} onClick={() => drop(g.id)}>
          <span className={styles.top}>
            <span className={styles.name}>{g.name}</span>
            <Icon name="check" size={16} className={styles.tick} />
          </span>
        </button>
      ))}
      {live.map((m) => {
        const on = value.some((v) => v.id === m.id);
        return (
          <button
            key={m.id}
            type="button"
            aria-pressed={on}
            className={`${styles.card} ${on ? styles.on : ''}`}
            onClick={() => (on ? drop(m.id) : onChange([...value, { id: m.id, name: matchName(m) }]))}
            disabled={full && !on}
          >
            <span className={styles.top}>
              <span className={styles.format}>{matchFormat(m)}</span>
              <span className={styles.series}>{m.series.name}</span>
              {on && <Icon name="check" size={16} className={styles.tick} />}
            </span>
            <Side match={m} team={m.homeTeam} />
            <Side match={m} team={m.awayTeam} />
          </button>
        );
      })}
    </div>
  );
}
