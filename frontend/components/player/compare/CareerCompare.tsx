'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import type { PlayerProfile } from '@/types';
import { getApiPlayerPage, withFreshForm } from '@/lib/api';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { SERVER_ZONE, formatInZone } from '@/lib/datetime';
import {
  compareFormats,
  compareRows,
  formFigure,
  missingNote,
  opponentOf,
  pickedFormats,
  recentIn,
  type CareerMode,
  type CompareCell,
  type CompareFormat,
} from '@/lib/compare';
import { formatSlug } from '@/lib/matchup';
import { tierOf } from '../FormCard';
import Segmented from '../../ui/Segmented';
import EmptyState from '../../ui/EmptyState';
import Skeleton, { stagger } from '../../ui/Skeleton';
import styles from './CareerCompare.module.scss';

type Form = Pick<PlayerProfile, 'recentBatting' | 'recentBowling'>;

const FORM_TTL_MS = 10 * 60_000;
const forms = new Map<string, { at: number; read: Promise<Form | null> }>();

/**
 * Recent form from the page read, which drops tour practice matches, with live matches re-read off
 * their cards. Null when it fails: no form is shown rather than a wrong one.
 */
function readForm(id: string) {
  const held = forms.get(id);
  if (held && Date.now() - held.at < FORM_TTL_MS) return held.read;
  const read = getApiPlayerPage(id)
    .then((p) => (p ? withFreshForm(p).catch(() => p) : null))
    .then((p) => (p ? { recentBatting: p.recentBatting, recentBowling: p.recentBowling } : null))
    .catch(() => null);
  forms.set(id, { at: Date.now(), read });
  read.then((f) => f ?? forms.delete(id));
  return read;
}

/** Each player's form: undefined while it loads, null when it couldn't. */
function useForms(ids: [string, string]): [Form | null | undefined, Form | null | undefined] {
  const [loaded, setLoaded] = useState<Record<string, Form | null>>({});
  const [x, y] = ids;
  useEffect(() => {
    let live = true;
    for (const id of [x, y]) {
      readForm(id).then((f) => live && setLoaded((prev) => (prev[id] === f ? prev : { ...prev, [id]: f })));
    }
    return () => {
      live = false;
    };
  }, [x, y]);
  return [loaded[x], loaded[y]];
}

export default function CareerCompare({
  mode,
  players,
  format,
  onFormat,
}: {
  mode: CareerMode;
  players: [PlayerProfile, PlayerProfile];
  /** A slug, "all", or empty for the format both played most. */
  format: string;
  onFormat: (format: string) => void;
}) {
  const [a, b] = players;
  const recent = useForms([a.id, b.id]);
  const offered = compareFormats(mode, a, b);
  if (!offered.length) {
    return (
      <EmptyState
        compact
        icon={mode === 'batters' ? 'player' : 'ball'}
        title={
          mode === 'batters'
            ? 'Neither has played international cricket'
            : 'Neither has bowled in international cricket'
        }
      />
    );
  }

  const shown = pickedFormats(mode, a, b, format);
  const stacked = shown.length > 1;

  return (
    <div className={styles.root}>
      {offered.length > 1 && (
        <Segmented
          className={styles.filter}
          label="Format"
          value={stacked ? 'all' : formatSlug(shown[0])}
          options={[{ value: 'all', label: 'All' }, ...offered.map((f) => ({ value: formatSlug(f), label: f }))]}
          onChange={onFormat}
        />
      )}
      {shown.map((f) => (
        <FormatTable key={f} mode={mode} format={f} players={players} titled={stacked} />
      ))}
      <RecentStrip mode={mode} players={players} forms={recent} formats={shown} />
    </div>
  );
}

function FormatTable({
  mode,
  format,
  players,
  titled,
}: {
  mode: CareerMode;
  format: CompareFormat;
  players: [PlayerProfile, PlayerProfile];
  titled: boolean;
}) {
  const [a, b] = players;
  const rows = compareRows(mode, format, a, b);
  const note = missingNote(mode, format, players);
  const discipline = mode === 'batters' ? 'batting' : 'bowling';
  return (
    <section className={styles.card}>
      {titled && <h2 className={styles.heading}>{format}</h2>}
      <table className={styles.table}>
        <caption className={styles.srOnly}>{`${a.name} and ${b.name}, ${format} ${discipline}`}</caption>
        <thead>
          <tr>
            <th scope="col" className={styles.name}>
              {a.name}
            </th>
            <th scope="col">
              <span className={styles.srOnly}>Figure</span>
            </th>
            <th scope="col" className={styles.name}>
              {b.name}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <Cell cell={r.cells[0]} />
              <th scope="row" className={styles.label}>
                {r.label}
              </th>
              <Cell cell={r.cells[1]} />
            </tr>
          ))}
        </tbody>
      </table>
      {note && <p className={styles.note}>{note}</p>}
    </section>
  );
}

function Cell({ cell }: { cell: CompareCell }) {
  return (
    <td className={`${styles.value} ${cell.better ? styles.better : ''}`}>
      {cell.spoken ? (
        <>
          <span aria-hidden="true">{cell.text}</span>
          <span className={styles.srOnly}>{cell.spoken}</span>
        </>
      ) : (
        cell.text
      )}
      {cell.better && <span className={styles.srOnly}> (better)</span>}
    </td>
  );
}

const fmtDate = (iso: string | null) => (iso ? formatInZone(iso, 'date', SERVER_ZONE) : '');

function RecentStrip({
  mode,
  players,
  forms: pair,
  formats,
}: {
  mode: CareerMode;
  players: [PlayerProfile, PlayerProfile];
  forms: [Form | null | undefined, Form | null | undefined];
  formats: CompareFormat[];
}) {
  // Shown once both have answered, so the card doesn't fill in one side at a time.
  if (pair[0] === undefined || pair[1] === undefined) return null;
  const lists = pair.map((f) => (f ? recentIn(mode, f, formats) : null));
  if (!lists.some((l) => l?.length)) return null;
  const stacked = formats.length > 1;
  const discipline = mode === 'batters' ? 'batting' : 'bowling';
  return (
    <section className={styles.card}>
      <h2 className={styles.heading}>{`Last ${stacked ? 'international' : formats[0]} innings`}</h2>
      <div className={styles.recent}>
        {players.map((p, i) => (
          <div key={p.id} className={styles.side}>
            <h3 className={styles.name}>{p.name}</h3>
            {lists[i] === null ? (
              <p className={styles.none}>Couldn’t load</p>
            ) : lists[i].length ? (
              <ol className={styles.innings}>
                {lists[i].map((e, n) => {
                  const date = fmtDate(e.date);
                  const body = (
                    <>
                      <span
                        className={`${styles.fig} ${styles[tierOf(Number.parseInt(e.figures, 10) || 0, discipline)]}`}
                      >
                        {formFigure(e)}
                      </span>
                      <span className={styles.against}>
                        {[opponentOf(e.fixture) && `v ${opponentOf(e.fixture)}`, stacked ? e.format : null]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                      {date && <span className={styles.srOnly}>{`, ${date}`}</span>}
                    </>
                  );
                  return (
                    <li key={`${e.matchId ?? 'm'}-${n}`}>
                      {e.matchId ? (
                        <Link {...ON_INTENT} href={`/matches/${e.matchId}`} className={styles.inn}>
                          {body}
                        </Link>
                      ) : (
                        <span className={styles.inn}>{body}</span>
                      )}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className={styles.none}>None lately</p>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

const SK_ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

export function CareerCompareSkeleton() {
  return (
    <div className={styles.card} aria-busy="true">
      <span className={styles.srOnly} role="status">
        Loading their careers
      </span>
      <div className={`${styles.skRows} ${stagger}`}>
        {SK_ROWS.map((i) => (
          <Skeleton key={i} className={styles.skRow} />
        ))}
      </div>
    </div>
  );
}
