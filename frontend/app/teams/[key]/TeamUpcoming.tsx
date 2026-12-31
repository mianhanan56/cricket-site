'use client';

import { useEffect, useRef, useState } from 'react';
import type { Match } from '@/types';
import UpcomingRail from '@/components/home/UpcomingRail';
import { SectionHead } from '@/components/ui/Section';
import styles from './team.module.scss';

/** The next few fixtures, and the rest already loaded one tap away rather than hidden behind a count. */
export default function TeamUpcoming({ matches, initial }: { matches: Match[]; initial: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? matches.length : Math.min(initial, matches.length);
  const more = matches.length - shown;
  const section = useRef<HTMLElement>(null);

  // The button goes once everything shows, so focus moves on to the first fixture it revealed.
  useEffect(() => {
    if (all) section.current?.querySelectorAll<HTMLElement>('a[href^="/matches/"]')[initial]?.focus();
  }, [all, initial]);

  return (
    <section ref={section} className={styles.section} aria-labelledby="team-upcoming">
      <SectionHead id="team-upcoming" title="Upcoming" count={matches.length} />
      <UpcomingRail matches={matches} limit={shown} />
      {more > 0 && (
        <button type="button" className={styles.showAll} onClick={() => setAll(true)}>
          {more} more {more === 1 ? 'fixture' : 'fixtures'}
        </button>
      )}
    </section>
  );
}
