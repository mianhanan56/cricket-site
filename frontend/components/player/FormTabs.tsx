'use client';

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { shownBowling } from '@/lib/playerForm';
import { isSeriesFormatKey } from '@/lib/playerSeries';
import Segmented from '../ui/Segmented';
import { SectionHead } from '../ui/Section';
import type { Discipline } from './FormCard';
import { useLiveProfile } from './LiveProfile';

export type FormView = 'recent' | 'series';

const DisciplineContext = createContext<{ picked: Discipline | null; pick: (d: Discipline) => void } | null>(null);

/** Batting or bowling: one pick for both views inside the Form section, the view's own outside it. */
export function useFormDiscipline(fallback: Discipline): [Discipline, (d: Discipline) => void] {
  const shared = useContext(DisciplineContext);
  const [own, setOwn] = useState(fallback);
  return shared ? [shared.picked ?? fallback, shared.pick] : [own, setOwn];
}

/**
 * Recent form and series performance as two views of one section. Both stay mounted, so a
 * series picked in one visit to the tab is still there on the next.
 */
export default function FormTabs({
  recent: recentView,
  series,
  className,
}: {
  recent: ReactNode;
  series: ReactNode;
  className?: string;
}) {
  const player = useLiveProfile();
  const recent = player.recentBatting.length > 0 || shownBowling(player).length > 0;
  const [picked, setView] = useState<FormView>(recent ? 'recent' : 'series');
  const view = recent ? picked : 'series';
  // A link that names a series or a format came for the series view.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const format = q.get('format');
    if (/^[A-Za-z0-9]{1,12}$/.test(q.get('series') ?? '') || (isSeriesFormatKey(format) && format !== 'all')) setView('series');
  }, []);
  const [discipline, pick] = useState<Discipline | null>(null);
  const shared = useMemo(() => ({ picked: discipline, pick }), [discipline]);

  return (
    <DisciplineContext.Provider value={shared}>
      <section className={className} aria-labelledby="form">
        <SectionHead title={recent ? 'Form' : 'Series performance'} id="form" end>
          {recent && (
            <Segmented
              label="Form view"
              value={view}
              options={[
                { value: 'recent', label: 'Recent' },
                { value: 'series', label: 'By series' },
              ]}
              onChange={setView}
            />
          )}
        </SectionHead>
        {recent && <div hidden={view !== 'recent'}>{recentView}</div>}
        <div hidden={view !== 'series'}>{series}</div>
      </section>
    </DisciplineContext.Provider>
  );
}
