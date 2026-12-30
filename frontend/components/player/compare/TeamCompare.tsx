'use client';

import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import type { Team, TeamCrest } from '@/types';
import { isRejectedRequest, teamLogoUrl } from '@/lib/api';
import { getApiRivalry, type Rivalry, type RivalryBatter, type RivalryBowler } from '@/lib/api/rivalry';
import {
  meetingMark,
  meetingsIn,
  pickedRivalryFormat,
  recordOf,
  recordTitle,
  rivalryFormats,
  scopeOf,
} from '@/lib/rivalry';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { formatSlug } from '@/lib/matchup';
import type { Pair } from '@/lib/compare';
import type { SearchEntity } from '@/lib/searchIndex';
import { SERVER_ZONE, formatInZone } from '@/lib/datetime';
import { plural } from '@/lib/text';
import Segmented from '../../ui/Segmented';
import EmptyState from '../../ui/EmptyState';
import Icon from '../../ui/Icon';
import Skeleton, { stagger } from '../../ui/Skeleton';
import TeamBadge from '../../ui/TeamBadge';
import { FormRow, MoreToggle } from '../FormCard';
import formStyles from '../FormCard.module.scss';
import PlayerPicker from './PlayerPicker';
import compareStyles from './PlayerCompare.module.scss';
import styles from './TeamCompare.module.scss';

type RivalryState =
  { status: 'loading' } | { status: 'ready'; rivalry: Rivalry } | { status: 'error' } | { status: 'unavailable' };

const READ_TTL_MS = 10 * 60_000;
const reads = new Map<string, { at: number; read: Promise<Rivalry | null> }>();
function readRivalry(a: string, b: string) {
  const id = `${a}|${b}`;
  const held = reads.get(id);
  if (held && Date.now() - held.at < READ_TTL_MS) return held.read;
  // A 404 is a Worker without the route yet, which a retry doesn't change.
  const read = getApiRivalry(a, b).catch((err) => {
    if (isRejectedRequest(err)) return null;
    throw err;
  });
  reads.set(id, { at: Date.now(), read });
  read.catch(() => reads.delete(id));
  return read;
}

function useRivalry(a: string, b: string, attempt: number): RivalryState {
  const [state, setState] = useState<{ id: string; state: RivalryState } | null>(null);
  // The attempt is part of the id, so Try again shows loading rather than the error it replaces.
  const id = a && b ? `${a}|${b}|${attempt}` : '';
  useEffect(() => {
    if (!id) return;
    let live = true;
    const settle = (s: RivalryState) => live && setState({ id, state: s });
    readRivalry(a, b).then(
      (rivalry) => settle(rivalry ? { status: 'ready', rivalry } : { status: 'unavailable' }),
      () => settle({ status: 'error' })
    );
    return () => {
      live = false;
    };
  }, [id, a, b]);
  return state?.id === id ? state.state : { status: 'loading' };
}

const fmtDate = (iso: string) => formatInZone(iso, 'date', SERVER_ZONE);
const rate = (n: number | null) => (n === null ? '—' : n.toFixed(2));
const MEETINGS_OPEN = 5;

/** The men's international sides, as the team search boxes list them. */
export const teamOptions = (teams: TeamCrest[]): SearchEntity[] =>
  teams.map((t) => ({
    type: 'team',
    id: t.id,
    label: t.name,
    sub: t.shortName,
    href: `/teams/${t.id}`,
    hay: `${t.name} ${t.shortName}`.toLowerCase(),
    logo: t.logo,
  }));

export function crestFor(teams: TeamCrest[], id: string): TeamCrest | null {
  if (!id) return null;
  return teams.find((t) => t.id === id) ?? { id, name: id, shortName: id, logo: teamLogoUrl(id) };
}

/** Two sides' record, meetings and leaders, under the board. */
export function TeamRivalry({
  pair: [a, b],
  format,
  onFormat,
  onRetried,
}: {
  pair: Pair;
  format: string;
  onFormat: (format: string) => void;
  /** Try again's button goes while it reloads: where focus goes instead. */
  onRetried: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const state = useRivalry(a, b, attempt);
  return (
    <RivalryResult
      key={`${a}|${b}`}
      state={state}
      format={format}
      onFormat={onFormat}
      onRetry={() => {
        reads.delete(`${a}|${b}`);
        setAttempt((n) => n + 1);
        onRetried();
      }}
    />
  );
}

export function TeamSide({
  team,
  search,
  options,
  exclude,
  inputRef,
  onPick,
  onRemove,
}: {
  team: TeamCrest | null;
  search: string;
  options: SearchEntity[];
  exclude: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onPick: (id: string) => void;
  onRemove: () => void;
}) {
  return (
    <>
      {team ? (
        <>
          <TeamBadge name={team.name} shortName={team.shortName} logo={team.logo} size="lg" />
          <Link {...ON_INTENT} href={`/teams/${team.id}`} className={compareStyles.name}>
            {team.name}
          </Link>
          <button type="button" className={compareStyles.remove} aria-label={`Remove ${team.name}`} onClick={onRemove}>
            <Icon name="close" size={16} />
          </button>
        </>
      ) : (
        <>
          <span className={compareStyles.well} aria-hidden="true">
            <Icon name="teams" size={24} />
          </span>
          <PlayerPicker
            label={search}
            noun="team"
            options={options}
            exclude={exclude ? [exclude] : []}
            onPick={onPick}
            inputRef={inputRef}
          />
        </>
      )}
    </>
  );
}

function RivalryResult({
  state,
  format,
  onFormat,
  onRetry,
}: {
  state: RivalryState;
  format: string;
  onFormat: (format: string) => void;
  onRetry: () => void;
}) {
  if (state.status === 'loading') return <RivalrySkeleton />;
  if (state.status === 'unavailable') {
    return <EmptyState compact icon="teams" title="Team head-to-heads aren’t available yet" />;
  }
  if (state.status === 'error') {
    return (
      <EmptyState
        compact
        icon="refresh"
        title="Couldn’t load their meetings"
        action={{ label: 'Try again', onClick: onRetry }}
      />
    );
  }

  const r = state.rivalry;
  const [one, two] = r.teams;
  if (!r.meetings.length) {
    return (
      <EmptyState
        compact
        icon="teams"
        title={`${one.name} and ${two.name} haven’t met in a Test, ODI or T20I on record`}
      />
    );
  }

  const formats = rivalryFormats(r);
  const picked = pickedRivalryFormat(r, format);
  const meetings = meetingsIn(r, picked);
  const leaders = r.leaders[scopeOf(picked)];
  const lists = [
    { title: 'Most runs', rows: leaders?.batting ?? [] },
    { title: 'Most wickets', rows: leaders?.bowling ?? [] },
  ].filter((l) => l.rows.length);

  return (
    <div className={compareStyles.result}>
      {formats.length > 1 && (
        <Segmented
          className={compareStyles.filter}
          label="Format"
          value={picked ? formatSlug(picked) : 'all'}
          options={[{ value: 'all', label: 'All' }, ...formats.map((f) => ({ value: formatSlug(f), label: f }))]}
          onChange={onFormat}
        />
      )}
      <RecordCard rivalry={r} meetings={meetings} title={recordTitle(picked, meetings)} />
      <Meetings key={picked ?? 'all'} rivalry={r} meetings={meetings} />
      {lists.length > 0 && (
        <div className={styles.leaders}>
          {lists.map((l) => (
            <Leaders key={l.title} title={l.title} teams={r.teams} rows={l.rows} />
          ))}
        </div>
      )}
    </div>
  );
}

function RecordCard({
  rivalry: r,
  meetings,
  title,
}: {
  rivalry: Rivalry;
  meetings: Rivalry['meetings'];
  title: string;
}) {
  const headingId = useId();
  const [one, two] = r.teams;
  const rec = recordOf(meetings, [one.id, two.id]);
  const decided = rec.wins[0] + rec.wins[1];
  const share = decided ? Math.round((rec.wins[0] / decided) * 100) : 50;
  const gap = share > 0 && share < 100 ? 1 : 0;
  const others = [
    rec.drawn > 0 && `${rec.drawn} drawn, tied or no result`,
    rec.unresolved > 0 && `${plural(rec.unresolved, 'result', 'results')} not on record`,
  ].filter(Boolean);

  return (
    <section className={formStyles.card} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        {title}
      </h2>
      <div className={styles.record}>
        <Score
          team={one}
          wins={r.resultsReady ? rec.wins[0] : null}
          leading={r.resultsReady && rec.wins[0] > rec.wins[1]}
        />
        <p className={styles.played}>
          <span className={styles.playedNum}>{rec.played}</span>
          <span className={styles.playedLabel}>{rec.played === 1 ? 'match' : 'matches'}</span>
        </p>
        <Score
          team={two}
          wins={r.resultsReady ? rec.wins[1] : null}
          leading={r.resultsReady && rec.wins[1] > rec.wins[0]}
          end
        />
      </div>
      {r.resultsReady && decided > 0 && (
        <svg className={styles.bar} viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
          {share > 0 && <rect className={styles.barOne} x="0" y="0" width={share - gap / 2} height="6" />}
          {share < 100 && (
            <rect className={styles.barTwo} x={share + gap / 2} y="0" width={100 - share - gap / 2} height="6" />
          )}
        </svg>
      )}
      {r.resultsReady && others.length > 0 && <p className={styles.others}>{others.join(' · ')}</p>}
    </section>
  );
}

function Score({ team, wins, leading, end }: { team: Team; wins: number | null; leading: boolean; end?: boolean }) {
  return (
    <div className={`${styles.score} ${end ? styles.scoreEnd : ''}`} data-leading={leading || undefined}>
      <TeamBadge name={team.name} shortName={team.shortName} logo={team.logo} size="sm" />
      <span className={styles.scoreName}>{team.shortName}</span>
      {wins !== null && (
        <span className={styles.wins}>
          {wins}
          <span className={styles.srOnly}> {wins === 1 ? 'win' : 'wins'}</span>
        </span>
      )}
    </div>
  );
}

function Meetings({ rivalry: r, meetings }: { rivalry: Rivalry; meetings: Rivalry['meetings'] }) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const shown = open ? meetings : meetings.slice(0, MEETINGS_OPEN);
  const fixture = `${r.teams[0].name} v ${r.teams[1].name}`;

  return (
    <section className={formStyles.card} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        {meetings.length > MEETINGS_OPEN ? 'Last meetings' : 'Meetings'}
      </h2>
      <ol className={formStyles.list}>
        {shown.map((m) => (
          <FormRow
            key={m.key}
            href={`/matches/${m.key}`}
            fig={meetingMark(m, r.teams)}
            tier="plain"
            title={m.result ?? fixture}
            sub={`${fmtDate(m.date)} · ${m.format}`}
          />
        ))}
      </ol>
      {meetings.length > MEETINGS_OPEN && (
        <MoreToggle
          open={open}
          count={meetings.length}
          noun={['meeting', 'meetings']}
          onToggle={() => setOpen((o) => !o)}
        />
      )}
    </section>
  );
}

function Leaders({
  title,
  teams,
  rows,
}: {
  title: string;
  teams: Rivalry['teams'];
  rows: Array<RivalryBatter | RivalryBowler>;
}) {
  const headingId = useId();
  const short = (key: string) => teams.find((t) => t.id === key)?.shortName ?? '';
  return (
    <section className={formStyles.card} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        {title}
      </h2>
      <ol className={styles.rows}>
        {rows.map((p) => (
          <FormRow
            key={p.key}
            href={`/players/${p.key}`}
            fig={'runs' in p ? p.runs.toLocaleString('en-US') : String(p.wickets)}
            tier="plain"
            title={p.name}
            sub={[short(p.teamKey), ...('runs' in p ? battingLine(p) : bowlingLine(p))].filter(Boolean).join(' · ')}
          />
        ))}
      </ol>
    </section>
  );
}

const battingLine = (p: RivalryBatter) => [
  plural(p.innings, 'innings', 'innings'),
  `avg ${rate(p.average)}`,
  p.hundreds > 0 ? plural(p.hundreds, 'hundred', 'hundreds') : null,
];

const bowlingLine = (p: RivalryBowler) => [
  plural(p.matches, 'match', 'matches'),
  `avg ${rate(p.average)}`,
  p.best ? `best ${p.best}` : null,
];

export function RivalrySkeleton() {
  return (
    <div className={`${compareStyles.result} ${stagger}`} aria-busy="true">
      <span className={styles.srOnly} role="status">
        Loading their meetings
      </span>
      <div className={formStyles.card}>
        <Skeleton variant="text" width="40" />
        <Skeleton className={styles.skBlock} />
      </div>
      <div className={formStyles.card}>
        <Skeleton variant="text" width="30" />
        <div className={formStyles.list}>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className={styles.skBlock} />
          ))}
        </div>
      </div>
    </div>
  );
}
