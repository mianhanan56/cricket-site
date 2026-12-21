'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { loadSearchIndex, querySearch, type RemoteIndex, type SearchEntity } from '@/lib/searchIndex';
import Icon from '../../ui/Icon';
import styles from './PlayerPicker.module.scss';

const RESULTS = 8;

const toEntities = (index: RemoteIndex | null): SearchEntity[] =>
  (index?.players ?? []).map((p) => ({
    type: 'player',
    id: p.id,
    label: p.name,
    sub: p.country,
    href: `/players/${p.id}`,
    hay: `${p.name} ${p.country}`.toLowerCase(),
    weight: p.picks,
  }));

export default function PlayerPicker({
  exclude,
  disabled,
  onPick,
}: {
  exclude: readonly string[];
  disabled: boolean;
  onPick: (id: string) => void;
}) {
  const id = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [entities, setEntities] = useState<SearchEntity[] | null>(null);
  const requested = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The squad list is ~470 KB, so it is only fetched once someone reaches for the box.
  const load = () => {
    if (requested.current) return;
    requested.current = true;
    loadSearchIndex((index) => setEntities(toEntities(index)));
  };

  const results = useMemo(
    () => querySearch((entities ?? []).filter((e) => !exclude.includes(e.id)), q, RESULTS),
    [entities, exclude, q]
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const commit = (entity: SearchEntity | undefined) => {
    if (!entity) return;
    onPick(entity.id);
    setQ('');
    setOpen(false);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setOpen(true);
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => Math.min(Math.max(i + step, 0), Math.max(results.length - 1, 0)));
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      commit(results[active]);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  };

  const showMenu = open && q.trim().length > 0;
  const activeId = showMenu && results[active] ? `${id}-${results[active].id}` : undefined;

  return (
    <div className={styles.root} ref={rootRef}>
      <label className={styles.field}>
        <Icon name="search" size={17} className={styles.icon} />
        <span className={styles.srOnly}>Add a player</span>
        <input
          ref={inputRef}
          className={styles.input}
          type="text"
          placeholder={disabled ? 'Remove a player to add another' : 'Add a player'}
          disabled={disabled}
          value={q}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={showMenu}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          onFocus={load}
          onChange={(e) => {
            load();
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={onKeyDown}
        />
      </label>

      {showMenu && (
        <ul id={`${id}-list`} className={styles.menu} role="listbox" aria-label="Players">
          {results.map((p, i) => (
            <li
              key={p.id}
              id={`${id}-${p.id}`}
              role="option"
              aria-selected={i === active}
              className={`${styles.option} ${i === active ? styles.optionActive : ''}`}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commit(p)}
            >
              <span className={styles.optionName}>{p.label}</span>
              {p.sub && <span className={styles.optionMeta}>{p.sub}</span>}
            </li>
          ))}
          {!results.length && (
            <li className={styles.none}>{entities ? `No player matches “${q.trim()}”` : 'Loading players'}</li>
          )}
        </ul>
      )}
    </div>
  );
}
