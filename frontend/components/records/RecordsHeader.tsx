'use client';

import { startTransition, useOptimistic } from 'react';
import { useRouter } from 'next/navigation';
import FilterMenu from '@/components/ui/FilterMenu';
import FilterSheet from '@/components/ui/FilterSheet';
import { PageHeader } from '@/components/ui/Section';
import ShareButton from '@/components/ui/ShareButton';
import type { RecordFormat } from '@/lib/api';
import {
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

type Years = Record<RecordFormat, number[]>;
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

/** The heading and its choices. Every combination is its own page. */
export default function RecordsHeader({ title, years, ...current }: Choice & { title: string; years: Years | null }) {
  const router = useRouter();
  // The menus show the new pick while its page loads.
  const [choice, setChoice] = useOptimistic<Choice>(current);

  const isYearOnly = (c: Choice) => Boolean(recordKindBySlug(c.kind)?.yearOnly);
  // Year lists can't be filtered by team, so a team's list is always all-time.
  const yearsFor = (c: Choice) => (c.team === 'all' ? yearsOf(years, c.format) : []);
  const normalize = (c: Choice): Choice => ({ ...c, period: periodIn(yearsFor(c), c.period, isYearOnly(c)) });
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
  const formats = (c: Choice) =>
    formatsFor(c.team).filter((f) => !isYearOnly(c) || yearsOf(years, f.value).length > 0);
  const periods = (c: Choice) => [
    ...(isYearOnly(c) ? [] : [{ value: 'all-time', label: periodLabel('all-time') }]),
    ...yearsFor(c).map((y) => ({ value: String(y), label: periodLabel(y) })),
  ];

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
            <FilterMenu label="Format" options={formats(choice)} {...menu('format')} />
            {!isYearOnly(choice) && <FilterMenu label="Team" options={teamsFor(choice.format)} align="end" {...menu('team')} />}
            {yearsFor(choice).length > 0 && (
              <FilterMenu label="Period" options={periods(choice)} align="end" highlight={!isYearOnly(choice)} {...menu('period')} />
            )}
            <ShareButton title={title} />
          </>
        }
      />

      <div className={styles.mobileTools}>
        <FilterSheet
          groups={(d) => [
            { key: 'kind', label: 'Record', options: kinds(d) },
            { key: 'format', label: 'Format', options: formats(d) },
            ...(isYearOnly(d) ? [] : [{ key: 'team', label: 'Team', options: teamsFor(d.format) }]),
            ...(yearsFor(d).length > 0 ? [{ key: 'period', label: 'Period', options: periods(d) }] : []),
          ]}
          value={choice}
          defaults={{ kind: 'most-runs', format: 'all', team: 'all', period: 'all-time' }}
          normalize={normalize}
          onApply={go}
          chips={false}
        />
        <ShareButton compact title={title} />
      </div>
    </>
  );
}
