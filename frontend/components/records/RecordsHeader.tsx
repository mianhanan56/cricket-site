'use client';

import { startTransition, useOptimistic } from 'react';
import { useRouter } from 'next/navigation';
import FilterMenu from '@/components/ui/FilterMenu';
import FilterSheet from '@/components/ui/FilterSheet';
import { PageHeader } from '@/components/ui/Section';
import Segmented from '@/components/ui/Segmented';
import ShareButton from '@/components/ui/ShareButton';
import type { RecordYears } from '@/lib/api';
import {
  formatOffered,
  hasAllTime,
  hasRecords,
  periodIn,
  periodLabel,
  RECORD_FORMATS,
  RECORD_KINDS,
  RECORD_TEAMS,
  RECORDS_LEAVE,
  recordFormatBySlug,
  recordKindBySlug,
  recordsPath,
  recordTeamBySlug,
} from '@/lib/records';
import styles from './RecordsHeader.module.scss';

type Years = RecordYears;
type Choice = { kind: string; format: string; team: string; period: string };

const FORMATS = RECORD_FORMATS.map((f) => ({ value: f.slug, label: f.tab }));

// Each menu offers only what the others allow: no Tests for Scotland, no Scotland in Tests.
const formatsFor = (slug: string) => {
  const team = recordTeamBySlug(slug);
  return team ? FORMATS.filter((f) => hasRecords(team, f.value)) : FORMATS;
};
const teamsFor = (format: string) => [
  { value: 'all', label: 'All' },
  ...RECORD_TEAMS.filter((t) => hasRecords(t, format)).map((t) => ({ value: t.slug, label: t.name })),
];

const yearsOf = (years: Years | null, slug: string) => {
  const format = recordFormatBySlug(slug);
  return (format && years?.[format.format]) || [];
};
const allTimeIn = (years: Years | null, slug: string) => {
  const format = recordFormatBySlug(slug);
  return !format || hasAllTime(years, format.format);
};

/** The heading and its choices. Every combination is its own page. */
export default function RecordsHeader({ title, years, ...current }: Choice & { title: string; years: Years | null }) {
  const router = useRouter();
  // The menus show the new pick while its page loads.
  const [choice, setChoice] = useOptimistic<Choice>(current);

  const isYearOnly = (c: Choice) => Boolean(recordKindBySlug(c.kind)?.yearOnly);
  // Years only: a list of single innings, or T20 before its all-time list is built.
  const yearsOnly = (c: Choice) => isYearOnly(c) || !allTimeIn(years, c.format);
  // Year lists can't be filtered by team, so a team's list is always all-time.
  const yearsFor = (c: Choice) => (c.team === 'all' ? yearsOf(years, c.format) : []);
  const normalize = (c: Choice): Choice => ({ ...c, period: periodIn(yearsFor(c), c.period, yearsOnly(c)) });
  const kinds = (c: Choice) =>
    RECORD_KINDS.filter((k) => !k.yearOnly || yearsFor(c).length > 0).map((k) => ({ value: k.slug, label: k.label }));
  const pathOf = (c: Choice) => {
    const { format, kind, period, team } = normalize(c);
    return recordsPath(format, kind, period, team === 'all' ? undefined : team);
  };
  const go = (next: Choice) => {
    // Not `current`: picking the old value again must cancel a page still loading.
    if (pathOf(next) === pathOf(choice)) return;
    window.dispatchEvent(new Event(RECORDS_LEAVE));
    startTransition(() => {
      setChoice(normalize(next));
      router.push(pathOf(next));
    });
  };
  const menu = <K extends keyof Choice>(key: K) => ({
    value: choice[key],
    onChange: (v: string) => go({ ...choice, [key]: v }),
    onIntent: (v: string) => router.prefetch(pathOf({ ...choice, [key]: v })),
  });
  // A team's own formats (no Tests for Scotland); T20 once it has a list; years-only lists where built.
  const formats = (c: Choice) =>
    formatsFor(c.team).filter((f) => {
      const spec = recordFormatBySlug(f.value);
      if (spec && !formatOffered(years, spec.format)) return false;
      return !isYearOnly(c) || yearsOf(years, f.value).length > 0;
    });
  const periods = (c: Choice) => [
    ...(yearsOnly(c) ? [] : [{ value: 'all-time', label: periodLabel('all-time') }]),
    ...yearsFor(c).map((y) => ({ value: String(y), label: periodLabel(y) })),
  ];
  // T20 has no team lists, so its Team menu would only ever say All.
  const hasTeams = (c: Choice) => !isYearOnly(c) && teamsFor(c.format).length > 1;

  return (
    <>
      <PageHeader
        eyebrow="Records"
        title={title}
        stacked
        asideClassName={styles.toolbar}
        aside={
          <>
            <FilterMenu label="Record" options={kinds(choice)} highlight={false} {...menu('kind')} />
            {hasTeams(choice) && <FilterMenu label="Team" options={teamsFor(choice.format)} align="end" {...menu('team')} />}
            {yearsFor(choice).length > 0 && (
              <FilterMenu label="Period" options={periods(choice)} align="end" highlight={!yearsOnly(choice)} {...menu('period')} />
            )}
          </>
        }
      />

      <div className={styles.formats}>
        <Segmented
          label="Format"
          value={choice.format}
          options={formats(choice)}
          onChange={(format) => go({ ...choice, format })}
          onIntent={(format) => router.prefetch(pathOf({ ...choice, format }))}
          fill
          className={styles.formatPills}
        />
        <ShareButton compact title={title} />
      </div>

      <div className={styles.mobileTools}>
        <FilterSheet
          groups={(d) => [
            { key: 'kind', label: 'Record', options: kinds(d) },
            ...(hasTeams(d) ? [{ key: 'team', label: 'Team', options: teamsFor(d.format) }] : []),
            ...(yearsFor(d).length > 0 ? [{ key: 'period', label: 'Period', options: periods(d) }] : []),
          ]}
          value={choice}
          defaults={{ kind: 'most-runs', format: choice.format, team: 'all', period: 'all-time' }}
          normalize={normalize}
          onApply={go}
          chips={false}
        />
      </div>
    </>
  );
}
