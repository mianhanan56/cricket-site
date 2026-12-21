'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { PlayerProfile } from '@/types';
import { getApiPlayerProfile, teamLogoUrl } from '@/lib/api';
import { useQueryTabs } from '@/hooks/useQueryTabs';
import {
  BATTING_ROWS,
  BOWLING_ROWS,
  COMPARE_LEVELS,
  COMPARE_MAX,
  COMPARE_QUERY_DEFAULTS,
  battingIn,
  bowlingIn,
  compareFormats,
  defaultFormat,
  leaders,
  parsePlayerIds,
  readCompareQuery,
  type CompareFormat,
  type CompareLevel,
  type StatRow,
} from '@/lib/playerCompare';
import Segmented from '../../ui/Segmented';
import EmptyState from '../../ui/EmptyState';
import Icon from '../../ui/Icon';
import Skeleton from '../../ui/Skeleton';
import TeamBadge from '../../ui/TeamBadge';
import PlayerPortrait from '../PlayerPortrait';
import PlayerPicker from './PlayerPicker';
import styles from './PlayerCompare.module.scss';

type Slot =
  | { id: string; state: 'loading' | 'missing' | 'error' }
  | { id: string; state: 'ready'; profile: PlayerProfile };

// One read per player per page visit, shared across re-renders; a failed read is dropped so it can be retried.
const reads = new Map<string, Promise<PlayerProfile | null>>();
function readProfile(id: string) {
  let read = reads.get(id);
  if (!read) {
    read = getApiPlayerProfile(id);
    reads.set(id, read);
    read.catch(() => reads.delete(id));
  }
  return read;
}

function useProfiles(ids: string[]): [Slot[], (id: string) => void] {
  const [loaded, setLoaded] = useState<Record<string, Slot>>({});
  const [attempt, setAttempt] = useState(0);
  const key = ids.join(',');

  useEffect(() => {
    let live = true;
    const settle = (slot: Slot) => {
      if (live) setLoaded((prev) => (prev[slot.id]?.state === slot.state && slot.state !== 'ready' ? prev : { ...prev, [slot.id]: slot }));
    };
    for (const id of key ? key.split(',') : []) {
      readProfile(id).then(
        (profile) => settle(profile ? { id, state: 'ready', profile } : { id, state: 'missing' }),
        () => settle({ id, state: 'error' })
      );
    }
    return () => {
      live = false;
    };
  }, [key, attempt]);

  const retry = useCallback((id: string) => {
    reads.delete(id);
    setLoaded((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAttempt((n) => n + 1);
  }, []);

  return [ids.map((id) => loaded[id] ?? { id, state: 'loading' }), retry];
}

const LEVEL_OPTIONS = [
  { value: 'international', label: 'International' },
  { value: 'domestic', label: 'Domestic' },
] as const;

const surname = (name: string) => name.trim().split(/\s+/).pop() ?? name;

export default function PlayerCompare() {
  const [query, setQuery] = useQueryTabs(COMPARE_QUERY_DEFAULTS, COMPARE_QUERY_DEFAULTS, readCompareQuery);
  // The URL is read after mount; until then a shared link would flash the empty state.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const ids = useMemo(() => parsePlayerIds(query.p), [query.p]);
  const [slots, retry] = useProfiles(ids);
  const ready = slots.flatMap((s) => (s.state === 'ready' ? [s.profile] : []));

  const levels = COMPARE_LEVELS.filter((l) => compareFormats(ready, l).length > 0);
  const level: CompareLevel = levels.find((l) => l === query.level) ?? levels[0] ?? 'international';
  const formats = compareFormats(ready, level);
  const format = formats.find((f) => f.slug === query.format) ?? defaultFormat(formats);

  const setIds = (next: string[]) => setQuery({ p: next.join(',') });

  if (!mounted) return <CompareSkeleton />;

  return (
    <div className={styles.root}>
      <div className={styles.controls}>
        <PlayerPicker exclude={ids} disabled={ids.length >= COMPARE_MAX} onPick={(id) => setIds([...ids, id])} />
        {format && (
          <div className={styles.filters}>
            {levels.length > 1 && (
              <Segmented
                label="Level"
                value={level}
                options={LEVEL_OPTIONS}
                onChange={(v) => setQuery({ level: v, format: '' })}
              />
            )}
            <Segmented
              label="Format"
              value={format.slug}
              options={formats.map((f) => ({ value: f.slug, label: f.label }))}
              onChange={(v) => setQuery({ format: v })}
            />
          </div>
        )}
      </div>

      {slots.length === 0 ? (
        <EmptyState icon="player" title="Add two or three players to compare their careers" />
      ) : (
        <CompareTable
          slots={slots}
          level={level}
          format={format}
          onRemove={(id) => setIds(ids.filter((x) => x !== id))}
          onRetry={retry}
        />
      )}
    </div>
  );
}

function CompareTable({
  slots,
  level,
  format,
  onRemove,
  onRetry,
}: {
  slots: Slot[];
  level: CompareLevel;
  format: CompareFormat | null;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  const label = format?.label ?? '';
  const batting = slots.map((s) => (s.state === 'ready' && format ? battingIn(s.profile, level, label) : null));
  const bowling = slots.map((s) => (s.state === 'ready' && format ? bowlingIn(s.profile, level, label) : null));

  const profileRows: Array<{ label: string; cell: (p: PlayerProfile) => React.ReactNode }> = [
    { label: 'Role', cell: (p) => p.role },
    { label: 'Age', cell: (p) => (p.age !== null ? p.age : '—') },
    { label: 'Bats', cell: (p) => <span className={styles.capitalize}>{p.bats ?? '—'}</span> },
    { label: 'Bowls', cell: (p) => <span className={styles.capitalize}>{p.bowls ?? '—'}</span> },
  ];
  if (level === 'international' && format) {
    profileRows.push({
      label: `ICC ${label} rank`,
      cell: (p) => {
        const ranks = p.rankings.filter((r) => r.format === label);
        if (!ranks.length) return '—';
        return (
          <span className={styles.ranks}>
            {ranks.map((r) => (
              <span key={r.discipline} className={styles.rank}>
                <span className={styles.rankPos}>#{r.position}</span>
                <span className={styles.rankRole}>{r.discipline}</span>
              </span>
            ))}
          </span>
        );
      },
    });
  }

  return (
    <div className={styles.board}>
      <table className={styles.table}>
        <caption className={styles.srOnly}>{format ? `${label} careers compared` : 'Players compared'}</caption>
        <thead>
          <tr>
            <td className={styles.corner} />
            {slots.map((s) => (
              <th key={s.id} scope="col" className={styles.headCell}>
                <PlayerHead slot={s} onRemove={() => onRemove(s.id)} onRetry={() => onRetry(s.id)} />
              </th>
            ))}
          </tr>
        </thead>

        <tbody>
          <GroupRow title="Profile" slots={slots} />
          {profileRows.map((row) => (
            <tr key={row.label}>
              <th scope="row">{row.label}</th>
              {slots.map((s) => (
                <td key={s.id}>{s.state === 'ready' ? row.cell(s.profile) : <Pending slot={s} />}</td>
              ))}
            </tr>
          ))}
        </tbody>

        {batting.some(Boolean) && <StatGroup title="Batting" rows={BATTING_ROWS} records={batting} slots={slots} />}
        {bowling.some(Boolean) && <StatGroup title="Bowling" rows={BOWLING_ROWS} records={bowling} slots={slots} />}
      </table>
    </div>
  );
}

function GroupRow({ title, slots }: { title: string; slots: Slot[] }) {
  return (
    <tr className={styles.groupRow}>
      <th scope="rowgroup">{title}</th>
      {slots.map((s) => (
        <td key={s.id} aria-hidden="true">
          {s.state === 'ready' ? surname(s.profile.name) : ''}
        </td>
      ))}
    </tr>
  );
}

function StatGroup<R>({
  title,
  rows,
  records,
  slots,
}: {
  title: string;
  rows: StatRow<R>[];
  records: Array<R | null>;
  slots: Slot[];
}) {
  return (
    <tbody>
      <GroupRow title={title} slots={slots} />
      {rows.map((row) => {
        const lead = leaders(records.map((r) => (r ? row.value(r) : null)), row.better);
        return (
          <tr key={row.label}>
            <th scope="row">{row.label}</th>
            {slots.map((s, i) => {
              const record = records[i];
              if (s.state !== 'ready') return <td key={s.id}><Pending slot={s} /></td>;
              return (
                <td key={s.id} data-lead={lead[i] || undefined}>
                  <span className={styles.value}>{record ? row.show(record) : '—'}</span>
                  {lead[i] && <span className={styles.srOnly}> (leads)</span>}
                </td>
              );
            })}
          </tr>
        );
      })}
    </tbody>
  );
}

function Pending({ slot }: { slot: Slot }) {
  return slot.state === 'loading' ? <Skeleton variant="text" width="50" className={styles.skCell} /> : <>—</>;
}

function PlayerHead({ slot, onRemove, onRetry }: { slot: Slot; onRemove: () => void; onRetry: () => void }) {
  const name = slot.state === 'ready' ? slot.profile.name : 'player';
  return (
    <div className={styles.head}>
      {slot.state === 'ready' ? (
        <>
          <PlayerPortrait name={slot.profile.name} src={slot.profile.image} size="md" />
          <Link href={`/players/${slot.profile.id}`} className={styles.headName}>
            {slot.profile.name}
          </Link>
          {slot.profile.countryShortName && (
            <span className={styles.headMeta}>
              <TeamBadge
                name={slot.profile.countryShortName}
                shortName={slot.profile.countryShortName}
                logo={teamLogoUrl(slot.profile.countryKey ?? undefined)}
                size="xs"
              />
              {slot.profile.countryShortName}
            </span>
          )}
        </>
      ) : slot.state === 'loading' ? (
        <>
          <Skeleton className={styles.skPortrait} />
          <Skeleton variant="text" width="80" />
        </>
      ) : (
        <>
          <span className={styles.headProblem}>{slot.state === 'missing' ? 'Player not found' : 'Couldn’t load'}</span>
          {slot.state === 'error' && (
            <button type="button" className={styles.retry} onClick={onRetry}>
              Try again
            </button>
          )}
        </>
      )}
      <button type="button" className={styles.remove} aria-label={`Remove ${name}`} onClick={onRemove}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

export function CompareSkeleton() {
  return (
    <div className={styles.root} role="status" aria-label="Loading comparison">
      <div className={styles.controls}>
        <Skeleton className={styles.skPicker} />
      </div>
      <Skeleton className={styles.skBoard} />
    </div>
  );
}
