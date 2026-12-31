'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SectionHead } from '@/components/ui/Section';
import styles from './team.module.scss';

/** Rendered result rows, the first few shown and the rest a tap away. */
export default function TeamResults({ rows, initial }: { rows: ReactNode[]; initial: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows.length : Math.min(initial, rows.length);
  const more = rows.length - shown;
  const list = useRef<HTMLUListElement>(null);

  // The button goes once everything shows, so focus moves on to the first row it revealed.
  useEffect(() => {
    if (all) (list.current?.children[initial]?.querySelector<HTMLElement>('a') ?? list.current)?.focus();
  }, [all, initial]);

  return (
    <section className={styles.section} aria-labelledby="team-results">
      <SectionHead id="team-results" title="Results" count={rows.length} />
      <ul ref={list} className={styles.results} tabIndex={-1}>
        {rows.slice(0, shown)}
      </ul>
      {more > 0 && (
        <button type="button" className={styles.showAll} onClick={() => setAll(true)}>
          {more} more {more === 1 ? 'result' : 'results'}
        </button>
      )}
    </section>
  );
}
