'use client';

import { useEffect, useId, useState } from 'react';
import type { PlayerProfile, TeamCrest } from '@/types';
import { isRejectedRequest } from '@/lib/api';
import { getApiPlayerVersus, type PlayerVersus, type VersusMatch } from '@/lib/api/rivalry';
import { meetingsIn, pickedRivalryFormat, recordTitle, rivalryFormats, scopeOf } from '@/lib/rivalry';
import { formatSlug } from '@/lib/matchup';
import { SERVER_ZONE, formatInZone } from '@/lib/datetime';
import { oversFrom } from '@/lib/overs';
import Segmented from '../../ui/Segmented';
import EmptyState from '../../ui/EmptyState';
import { FormRow, MoreToggle, StatTiles, type Tier } from '../FormCard';
import formStyles from '../FormCard.module.scss';
import { RivalrySkeleton } from './TeamCompare';
import compareStyles from './PlayerCompare.module.scss';
import styles from './TeamCompare.module.scss';

type VersusState =
  { status: 'loading' } | { status: 'ready'; versus: PlayerVersus } | { status: 'error' } | { status: 'unavailable' };

const READ_TTL_MS = 10 * 60_000;
const reads = new Map<string, { at: number; read: Promise<PlayerVersus | null> }>();
function readVersus(side: string, team: string, player: string) {
  const id = `${side}|${team}|${player}`;
  const held = reads.get(id);
  if (held && Date.now() - held.at < READ_TTL_MS) return held.read;
  // A 404, or a Worker that predates the player's part (null), is one a retry doesn't change.
  const read = getApiPlayerVersus(side, team, player).catch((err) => {
    if (isRejectedRequest(err)) return null;
    throw err;
  });
  reads.set(id, { at: Date.now(), read });
  read.catch(() => reads.delete(id));
  return read;
}

function useVersus(side: string, team: string, player: string, attempt: number): VersusState {
  const [state, setState] = useState<{ id: string; state: VersusState } | null>(null);
  const id = side && team && player ? `${side}|${team}|${player}|${attempt}` : '';
  useEffect(() => {
    if (!id) return;
    let live = true;
    readVersus(side, team, player).then(
      (versus) => live && setState({ id, state: versus ? { status: 'ready', versus } : { status: 'unavailable' } }),
      () => live && setState({ id, state: { status: 'error' } })
    );
    return () => {
      live = false;
    };
  }, [id, side, team, player]);
  return state?.id === id ? state.state : { status: 'loading' };
}

const fmtDate = (iso: string) => formatInZone(iso, 'date', SERVER_ZONE);
const rate = (n: number | null) => (n === null ? '—' : n.toFixed(2));
const MATCHES_OPEN = 8;

/** One player against one side: their record, and each match against them. */
export default function PlayerTeamCompare({
  profile,
  role,
  team,
  format,
  onFormat,
  onRetried,
}: {
  profile: PlayerProfile;
  role: 'batter' | 'bowler';
  team: TeamCrest;
  format: string;
  onFormat: (format: string) => void;
  onRetried: () => void;
}) {
  const side = profile.countryKey ?? '';
  const [attempt, setAttempt] = useState(0);
  const state = useVersus(side === team.id ? '' : side, team.id, profile.id, attempt);

  if (!side) {
    return <EmptyState compact icon="teams" title={`${profile.name} has no international side on record`} />;
  }
  if (side === team.id) {
    return <EmptyState compact icon="teams" title={`${profile.name} plays for ${team.name}: pick another side`} />;
  }
  if (state.status === 'loading') return <RivalrySkeleton />;
  if (state.status === 'unavailable') {
    return <EmptyState compact icon="teams" title="Player against team isn’t available yet" />;
  }
  if (state.status === 'error') {
    return (
      <EmptyState
        compact
        icon="refresh"
        title={`Couldn’t load ${profile.name}’s matches against ${team.name}`}
        action={{
          label: 'Try again',
          onClick: () => {
            reads.delete(`${side}|${team.id}|${profile.id}`);
            setAttempt((n) => n + 1);
            onRetried();
          },
        }}
      />
    );
  }

  const v = state.versus;
  if (!v.meetings.length) {
    return (
      <EmptyState
        compact
        icon="teams"
        title={`${profile.name} hasn’t played ${team.name} in a Test, ODI or T20I on record`}
      />
    );
  }

  const formats = rivalryFormats(v);
  const picked = pickedRivalryFormat(v, format);
  const matches = meetingsIn(v, picked);
  const totals = v.totals[scopeOf(picked)];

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
      <Record
        title={recordTitle(picked, matches)}
        role={role}
        totals={totals}
        none={`${profile.name} didn’t ${role === 'batter' ? 'bat' : 'bowl'} against ${team.name}`}
      />
      <Matches key={picked ?? 'all'} versus={v} matches={matches} role={role} team={team} />
    </div>
  );
}

function Record({
  title,
  role,
  totals,
  none,
}: {
  title: string;
  role: 'batter' | 'bowler';
  totals: PlayerVersus['totals'][keyof PlayerVersus['totals']];
  none: string;
}) {
  const headingId = useId();
  const bat = totals?.batting;
  const bowl = totals?.bowling;
  const stats: Array<[string, string | number]> | null =
    role === 'batter'
      ? bat
        ? [
            ['Matches', bat.matches],
            ['Innings', bat.innings],
            ['Runs', bat.runs.toLocaleString('en-US')],
            ['Average', rate(bat.average)],
            ['Strike rate', rate(bat.strikeRate)],
            ['100s', bat.hundreds],
            ['50s', bat.fifties],
            ['Highest', `${bat.highScore}${bat.highScoreNotOut ? '*' : ''}`],
          ]
        : null
      : bowl
        ? [
            ['Matches', bowl.matches],
            ['Wickets', bowl.wickets],
            ['Average', rate(bowl.average)],
            ['Economy', rate(bowl.economy)],
            ['Strike rate', rate(bowl.strikeRate)],
            ['Best', bowl.best || '—'],
            ['5 wickets', bowl.fiveWickets],
          ]
        : null;

  return (
    <section className={formStyles.card} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        {title}
      </h2>
      {stats ? <StatTiles stats={stats} /> : <p className={styles.others}>{none}</p>}
    </section>
  );
}

function figure(m: VersusMatch, role: 'batter' | 'bowler'): { fig: string; tier: Tier } {
  if (role === 'batter') {
    if (!m.innings) return { fig: 'DNB', tier: 'plain' };
    const notOut = m.notOuts === m.innings;
    return {
      fig: `${m.runs}${notOut ? '*' : ''}`,
      tier: m.runs >= 100 ? 'landmark' : m.runs >= 50 ? 'notable' : 'plain',
    };
  }
  if (!m.bowlInnings && !m.wickets) return { fig: 'DNB', tier: 'plain' };
  return {
    fig: `${m.wickets}/${m.bowlRuns}`,
    tier: m.wickets >= 5 ? 'landmark' : m.wickets >= 3 ? 'notable' : 'plain',
  };
}

function Matches({
  versus: v,
  matches,
  role,
  team,
}: {
  versus: PlayerVersus;
  matches: VersusMatch[];
  role: 'batter' | 'bowler';
  team: TeamCrest;
}) {
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const shown = open ? matches : matches.slice(0, MATCHES_OPEN);
  const fixture = `${v.teams[0].name} v ${v.teams[1].name}`;

  return (
    <section className={formStyles.card} aria-labelledby={headingId}>
      <h2 id={headingId} className={styles.heading}>
        Against {team.name}
      </h2>
      <ol className={formStyles.list}>
        {shown.map((m) => {
          const { fig, tier } = figure(m, role);
          // A Test's figure is both innings together.
          const inns = role === 'batter' ? m.innings : m.bowlInnings;
          const overs = role === 'bowler' && m.bowlBalls > 0 ? `${oversFrom(m.bowlBalls)} ov` : '';
          return (
            <FormRow
              key={m.key}
              href={`/matches/${m.key}`}
              fig={fig}
              tier={tier}
              title={m.result ?? fixture}
              sub={[fmtDate(m.date), m.format, inns > 1 ? `${inns} innings` : ''].filter(Boolean).join(' · ')}
              figSub={overs}
            />
          );
        })}
      </ol>
      {matches.length > MATCHES_OPEN && (
        <MoreToggle
          open={open}
          count={matches.length}
          noun={['match', 'matches']}
          onToggle={() => setOpen((o) => !o)}
        />
      )}
    </section>
  );
}
