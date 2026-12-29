'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useApiMatches } from '@/hooks/useApiMatches';
import { loadRemoteIndex, seriesInitials, type RemoteIndex } from '@/lib/searchIndex';
import { useFollows } from '@/lib/follows';
import { activeSeries, activeTeams } from '@/lib/alertSuggestions';
import { MAX_PICKS, type ScopeKind, type ScopePick } from '@/lib/automations';
import Icon from '../ui/Icon';
import styles from './EntityPicker.module.scss';

export type PickedEntity = ScopePick;

type Kind = Exclude<ScopeKind, 'ANY' | 'FOLLOWED' | 'MATCH'>;

const SUGGESTED = { TEAM: 8, SERIES: 6 };

/** "India" before "India Women": the exact name, then names that start with the query. */
function nameRank(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.trim().toLowerCase();
  return !q ? 2 : n === q ? 0 : n.startsWith(q) ? 1 : 2;
}

/** A typeahead over real teams, series and players the app knows about; picks several. */
export default function EntityPicker({
  kind,
  value,
  onChange,
}: {
  kind: Kind;
  value: PickedEntity[];
  onChange: (next: PickedEntity[]) => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const removeRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const filling = useRef(false);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [remote, setRemote] = useState<RemoteIndex | null>(null);
  const [remoteSettled, setRemoteSettled] = useState(false);
  const { matches } = useApiMatches({ intervalMs: 60_000 });
  const follows = useFollows();

  useEffect(() => {
    if (!filling.current) return;
    filling.current = false;
    removeRefs.current[value.length - 1]?.focus();
  }, [value.length]);

  useEffect(() => {
    loadRemoteIndex().then((data) => {
      setRemote(data);
      setRemoteSettled(true);
    });
  }, []);

  const pool = useMemo<Array<PickedEntity & { sub: string; tag?: string }>>(() => {
    const seen = new Map<string, PickedEntity & { sub: string; tag?: string }>();
    const add = (e: PickedEntity & { sub: string }) =>
      !seen.has(e.id) && e.id && seen.set(e.id, { ...e, tag: kind === 'SERIES' ? (seriesInitials(e.name) ?? undefined) : undefined });
    if (kind === 'TEAM') {
      follows.teams.forEach((t) => add({ id: t.id, name: t.name, sub: 'Following' }));
      matches.forEach((m) => [m.homeTeam, m.awayTeam].forEach((t) => add({ id: t.id, name: t.name, sub: t.shortName })));
      remote?.teams.forEach((t) => add({ id: t.id, name: t.name, sub: t.shortName }));
    } else if (kind === 'SERIES') {
      follows.series.forEach((s) => add({ ...s, sub: 'Following' }));
      matches.forEach((m) => add({ id: m.series.id, name: m.series.name, sub: m.format }));
      remote?.series?.forEach((s) => add({ id: s.id, name: s.name, sub: s.span }));
    } else {
      follows.players.forEach((p) => add({ ...p, sub: 'Following' }));
      remote?.players.forEach((p) => add({ id: p.id, name: p.name, sub: p.country }));
    }
    return [...seen.values()];
  }, [kind, follows, matches, remote]);

  const suggested = useMemo(
    () => (kind === 'TEAM' ? activeTeams(matches, SUGGESTED.TEAM) : kind === 'SERIES' ? activeSeries(matches, SUGGESTED.SERIES) : []),
    [kind, matches]
  );

  const picked = new Set(value.map((v) => v.id));
  // Player alerts saved before ids were kept hold the name as their id.
  const pickedNames = new Set(value.filter((v) => v.id === v.name).map((v) => v.name.toLowerCase()));
  const full = value.length >= MAX_PICKS;
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = pool
    .filter((e) => !picked.has(e.id) && !pickedNames.has(e.name.toLowerCase()))
    .filter((e) => terms.every((t) => `${e.name} ${e.sub}`.toLowerCase().includes(t) || e.tag === t))
    .map((e, i) => ({ e, rank: nameRank(e.name, q) * 1e4 + i }))
    .sort((x, y) => x.rank - y.rank)
    .slice(0, 8)
    .map(({ e }) => e);

  const noun = kind === 'TEAM' ? 'team' : kind === 'SERIES' ? 'series' : 'player';
  const nouns = noun === 'series' ? 'series' : `${noun}s`;
  const loading = !remoteSettled;
  const current = Math.min(active, results.length - 1);

  const choose = (e: PickedEntity) => {
    if (picked.has(e.id) || full) return;
    onChange([...value, { id: e.id, name: e.name }]);
    // The last pick disables search, which would drop focus to the page.
    filling.current = value.length + 1 >= MAX_PICKS && document.activeElement === inputRef.current;
    setQ('');
    setOpen(false);
  };

  // Focus moves to the next chip, or back to search, so a keyboard user keeps their place.
  const remove = (i: number) => {
    onChange(value.filter((_, j) => j !== i));
    const next = removeRefs.current[i + 1] ?? removeRefs.current[i - 1];
    if (next) next.focus();
    else inputRef.current?.focus();
  };

  const toggle = (e: PickedEntity) => {
    const at = value.findIndex((v) => v.id === e.id);
    if (at >= 0) onChange(value.filter((_, j) => j !== at));
    else choose(e);
  };

  return (
    <div className={styles.pickerWrap}>
      {value.length > 0 && (
        <ul className={styles.pickedList} aria-label={`Picked ${nouns}`}>
          {value.map((v, i) => (
            <li key={v.id} className={styles.picked}>
              <span className={styles.pickedName}>{v.name}</span>
              <button
                ref={(el) => {
                  removeRefs.current[i] = el;
                }}
                type="button"
                className={styles.pickedClear}
                onClick={() => remove(i)}
                aria-label={`Remove ${v.name}`}
              >
                <Icon name="close" size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.picker}>
        <label htmlFor={id} className={styles.srOnly}>
          Choose a {noun}
        </label>
        <Icon name="search" size={16} className={styles.pickerIcon} />
        <input
          ref={inputRef}
          id={id}
          className={styles.pickerInput}
          placeholder={full ? `${MAX_PICKS} ${nouns} picked` : value.length ? `Add another ${noun}` : `Find a ${noun}`}
          disabled={full}
          value={q}
          autoComplete="off"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={open && current >= 0 ? `${id}-opt-${current}` : undefined}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setOpen(true);
              setActive(Math.max(0, Math.min(current + 1, results.length - 1)));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive(Math.max(current - 1, 0));
            } else if (e.key === 'Enter' && open && results[current]) {
              e.preventDefault();
              choose(results[current]);
            } else if (e.key === 'Escape') setOpen(false);
          }}
        />
        {open && (
          <ul className={styles.pickerList} id={`${id}-list`} role="listbox">
            {results.length ? (
              results.map((e, i) => (
                <li
                  key={e.id}
                  id={`${id}-opt-${i}`}
                  role="option"
                  aria-selected={i === current}
                  className={`${styles.pickerItem} ${i === current ? styles.pickerActive : ''}`}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(e)}
                >
                  <span>{e.name}</span>
                  <span className={styles.pickerSub}>{e.sub}</span>
                </li>
              ))
            ) : loading ? (
              <li className={styles.pickerNone} role="presentation">
                Loading {nouns}…
              </li>
            ) : (
              <li className={styles.pickerNone} role="presentation">
                {q.trim() ? `No ${noun} matches “${q.trim()}”` : `No ${noun} to pick yet`}
              </li>
            )}
          </ul>
        )}
      </div>
      {suggested.length > 0 && (
        <div className={styles.suggest}>
          <span id={`${id}-suggest`} className={styles.suggestLabel}>
            {kind === 'TEAM' ? 'Currently active' : 'Current series'}
          </span>
          <ul className={styles.suggestList} aria-labelledby={`${id}-suggest`}>
            {suggested.map((e) => {
              const on = picked.has(e.id);
              return (
                <li key={e.id}>
                  <button
                    type="button"
                    aria-pressed={on}
                    className={`${styles.suggestItem} ${on ? styles.suggestOn : ''}`}
                    onClick={() => toggle(e)}
                    disabled={full && !on}
                  >
                    {on && <Icon name="check" size={14} />}
                    {e.name}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
