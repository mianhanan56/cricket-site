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
  label,
  exclude,
  onPick,
  inputRef,
  options,
  noun = 'player',
}: {
  /** "Search batter" — the placeholder and the accessible name. */
  label: string;
  exclude: readonly string[];
  onPick: (id: string) => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  /** A fixed list to choose from in place of every player. */
  options?: SearchEntity[];
  noun?: 'player' | 'team';
}) {
  const id = useId();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [loaded, setEntities] = useState<SearchEntity[] | null>(null);
  const entities = options ?? loaded;
  const requested = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // The squad list is ~470 KB, so it is only fetched once someone reaches for the box.
  const load = () => {
    if (options || requested.current) return;
    requested.current = true;
    loadSearchIndex((index) => {
      // Nothing came back: let the next keystroke ask again.
      if (!index) requested.current = false;
      setEntities(toEntities(index));
    });
  };

  const results = useMemo(
    () =>
      querySearch(
        (entities ?? []).filter((e) => !exclude.includes(e.id)),
        q,
        RESULTS
      ),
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
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActive(0);
        return;
      }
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
  const listed = showMenu && results.length > 0;
  const activeId = listed && results[active] ? `${id}-${results[active].id}` : undefined;

  return (
    <div
      className={styles.root}
      ref={rootRef}
      onBlur={(e) => {
        if (!rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <label className={styles.field}>
        <Icon name="search" size={17} className={styles.icon} />
        <span className={styles.srOnly}>{label}</span>
        <input
          ref={inputRef}
          className={styles.input}
          type="text"
          placeholder={label}
          value={q}
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded={listed}
          aria-controls={listed ? `${id}-list` : undefined}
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
        <div className={styles.menu}>
          {listed && (
            <ul id={`${id}-list`} role="listbox" aria-label={noun === 'team' ? 'Teams' : 'Players'}>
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
            </ul>
          )}
          {/* Stays mounted while the menu shows, so a change to its text is announced. */}
          <p role="status" className={listed ? styles.srOnly : styles.none}>
            {listed ? '' : entities ? `No ${noun} matches “${q.trim()}”` : 'Loading players'}
          </p>
        </div>
      )}
    </div>
  );
}
