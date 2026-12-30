'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { PlayerProfile, TeamCrest } from '@/types';
import { getApiPlayerProfile, isRejectedRequest, teamLogoUrl } from '@/lib/api';
import { useQueryTabs } from '@/hooks/useQueryTabs';
import { useMatchup, type MatchupState } from '@/hooks/useMatchup';
import { ON_INTENT } from '@/lib/intentPrefetch';
import { formatSlug, summarise, type Meeting } from '@/lib/matchup';
import {
  COMPARE_QUERY_DEFAULTS,
  COMPARE_TITLE,
  careerMode,
  compareTitle,
  kindOf,
  readCompareQuery,
  roleChange,
  rolesOf,
  slotKeys,
  swapQuery,
  type CompareMode,
  type SideRole,
} from '@/lib/compare';
import { SERVER_ZONE, formatInZone } from '@/lib/datetime';
import { plural } from '@/lib/text';
import Segmented from '../../ui/Segmented';
import FilterMenu from '../../ui/FilterMenu';
import { PageHeader } from '../../ui/Section';
import EmptyState from '../../ui/EmptyState';
import Icon from '../../ui/Icon';
import Skeleton, { stagger } from '../../ui/Skeleton';
import TeamBadge from '../../ui/TeamBadge';
import PlayerPortrait from '../PlayerPortrait';
import { FormRow, MoreToggle, StatTiles } from '../FormCard';
import formStyles from '../FormCard.module.scss';
import PlayerPicker from './PlayerPicker';
import CareerCompare, { CareerCompareSkeleton } from './CareerCompare';
import { RivalrySkeleton, TeamRivalry, TeamSide, crestFor, teamOptions } from './TeamCompare';
import PlayerTeamCompare from './PlayerTeamCompare';
import styles from './PlayerCompare.module.scss';

type Slot =
  { id: string; state: 'loading' | 'missing' | 'error' } | { id: string; state: 'ready'; profile: PlayerProfile };

const READ_TTL_MS = 10 * 60_000;
const reads = new Map<string, { at: number; read: Promise<PlayerProfile | null> }>();
function readProfile(id: string) {
  const held = reads.get(id);
  if (held && Date.now() - held.at < READ_TTL_MS) return held.read;
  // The upstream refuses an unknown key with a 400: that player does not exist, which no retry changes.
  const read = getApiPlayerProfile(id).catch((err) => {
    if (isRejectedRequest(err)) return null;
    throw err;
  });
  reads.set(id, { at: Date.now(), read });
  read.catch(() => reads.delete(id));
  return read;
}

function useProfiles(ids: string[]): [Slot[], (id: string) => void] {
  const [loaded, setLoaded] = useState<Record<string, Slot>>({});
  const [attempt, setAttempt] = useState(0);
  const key = ids.join(',');

  useEffect(() => {
    let live = true;
    const settle = (slot: Slot) => {
      if (live)
        setLoaded((prev) =>
          prev[slot.id]?.state === slot.state && slot.state !== 'ready' ? prev : { ...prev, [slot.id]: slot }
        );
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

  // Retry, and on remove: a player added back starts from a fresh read, not their old error.
  const forget = useCallback((id: string) => {
    reads.delete(id);
    setLoaded((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAttempt((n) => n + 1);
  }, []);

  return [ids.map((id) => loaded[id] ?? { id, state: 'loading' }), forget];
}

const fmtDate = (iso: string | null) => (iso ? formatInZone(iso, 'date', SERVER_ZONE) : '');
const rate = (n: number | null) => (n === null ? '—' : n.toFixed(2));
const nameOf = (slot: Slot | null) => (slot?.state === 'ready' ? slot.profile.name : 'This player');

/** Formats in the order they first appear, newest meeting first. */
const formatsOf = (meetings: Array<{ format: string }>) => [...new Set(meetings.map((m) => m.format))];

const LIST_OPEN = 8;

const ROLE_OPTIONS: Array<{ value: SideRole; label: string }> = [
  { value: 'batter', label: 'Batter' },
  { value: 'bowler', label: 'Bowler' },
  { value: 'team', label: 'Team' },
];

const capital = (r: SideRole) => r[0].toUpperCase() + r.slice(1);

export default function PlayerCompare({ teams }: { teams: TeamCrest[] }) {
  const [query, setQuery] = useQueryTabs(COMPARE_QUERY_DEFAULTS, COMPARE_QUERY_DEFAULTS, readCompareQuery);
  // The URL is read after mount; until then a shared link would flash the empty board.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const current = query.mode as CompareMode;
  const roles = rolesOf(current);
  const kind = kindOf(current);
  const mode = careerMode(current);
  const [k1, k2] = slotKeys(current);
  const first = query[k1];
  const second = query[k2];
  const playerIds = useMemo(
    () => [first, second].filter((id, i) => id && rolesOf(current)[i] !== 'team'),
    [first, second, current]
  );
  const [slots, forget] = useProfiles(playerIds);
  const [attempt, setAttempt] = useState(0);
  const slotOf = (id: string, i: 0 | 1) =>
    id && roles[i] !== 'team' ? (slots.find((s) => s.id === id) ?? null) : null;
  const one = slotOf(first, 0);
  const two = slotOf(second, 1);
  const options = useMemo(() => teamOptions(teams), [teams]);

  const faceoffRef = useRef<HTMLElement>(null);
  const firstInput = useRef<HTMLInputElement>(null);
  const secondInput = useRef<HTMLInputElement>(null);

  // A player who doesn't exist has no matches to read.
  const ready = one && two && one.state !== 'missing' && two.state !== 'missing';
  const matchupOn = ready && kind === 'matchup';
  const [batId, bowlId] = roles[0] === 'batter' ? [first, second] : [second, first];
  const matchup = useMatchup(matchupOn ? batId : null, matchupOn ? bowlId : null, attempt);

  const pick = (side: 0 | 1, id: string) => {
    // A career keeps its format across players; a matchup's formats are the pair's own.
    setQuery({ [side ? k2 : k1]: id, ...(kind === 'matchup' ? { format: '' } : {}) });
    // The picked slot's box goes away; move on to the empty one, or to the pair.
    const next = side === 0 ? (second ? null : secondInput) : first ? null : firstInput;
    requestAnimationFrame(() => (next?.current ?? faceoffRef.current)?.focus());
  };

  // The Try again button goes away while it reloads; keep focus on the pair, not the page body.
  const backToPair = () => faceoffRef.current?.focus({ preventScroll: true });
  const retry = (again: () => void) => {
    again();
    backToPair();
  };

  const remove = (side: 0 | 1, id: string) => {
    if (roles[side] !== 'team') forget(id);
    setQuery({ [side ? k2 : k1]: '', ...(kind === 'matchup' ? { format: '' } : {}) });
    requestAnimationFrame(() => (side ? secondInput : firstInput).current?.focus());
  };

  const header = <PageHeader eyebrow="Compare" title={mounted ? compareTitle(current) : COMPARE_TITLE} />;

  if (!mounted) {
    return (
      <>
        {header}
        <CompareSkeleton />
      </>
    );
  }

  const roleMenu = (side: 0 | 1) => (
    <FilterMenu
      label={side ? 'Second side' : 'First side'}
      value={roles[side]}
      options={ROLE_OPTIONS}
      onChange={(role) => setQuery(roleChange(query, side, role))}
      highlight={false}
      hideLabel
    />
  );

  const sideOf = (side: 0 | 1) => {
    const id = side ? second : first;
    const other = side ? first : second;
    const role = roles[side];
    const sameKind = (role === 'team') === (roles[side ? 0 : 1] === 'team');
    // Two boxes for the same role need different names.
    const search = `Search ${side && role === roles[0] ? 'another ' : ''}${role}`;
    const inputRef = side ? secondInput : firstInput;
    // One wrapper whatever the role, so the menu stays mounted (and focused) when a side turns into a team.
    return (
      <div className={styles.side}>
        {roleMenu(side)}
        {role === 'team' ? (
          <TeamSide
            team={crestFor(teams, id)}
            search={search}
            options={options}
            exclude={sameKind ? other : ''}
            inputRef={inputRef}
            onPick={(picked) => pick(side, picked)}
            onRemove={() => remove(side, id)}
          />
        ) : (
          <Side
            slot={side ? two : one}
            search={search}
            exclude={sameKind ? other : ''}
            inputRef={inputRef}
            onPick={(picked) => pick(side, picked)}
            onRemove={(picked) => remove(side, picked)}
            onRetry={(picked) => retry(() => forget(picked))}
          />
        )}
      </div>
    );
  };

  const both = one?.state === 'ready' && two?.state === 'ready' ? ([one.profile, two.profile] as const) : null;
  const playerSide: 0 | 1 = roles[0] === 'team' ? 1 : 0;
  const versusSlot = playerSide ? two : one;
  const versusTeam = crestFor(teams, playerSide ? first : second);

  return (
    <>
      {header}
      <div className={styles.root}>
        <section
          className={styles.faceoff}
          aria-label={`${capital(roles[0])} and ${roles[1]}`}
          ref={faceoffRef}
          tabIndex={-1}
        >
          {sideOf(0)}
          <button
            type="button"
            className={styles.swap}
            aria-label="Swap sides"
            disabled={!first && !second}
            onClick={() => setQuery(swapQuery(query))}
          >
            <Icon name="compare" size={20} />
          </button>
          {sideOf(1)}
        </section>

        {kind === 'teams' && first && second && (
          <TeamRivalry
            pair={[first, second]}
            format={query.format}
            onFormat={(format) => setQuery({ format })}
            onRetried={backToPair}
          />
        )}
        {kind === 'player-team' && versusTeam && versusSlot?.state === 'loading' && <RivalrySkeleton />}
        {kind === 'player-team' && versusTeam && versusSlot?.state === 'ready' && (
          <PlayerTeamCompare
            key={`${versusSlot.id}|${versusTeam.id}`}
            profile={versusSlot.profile}
            role={roles[playerSide] as 'batter' | 'bowler'}
            team={versusTeam}
            format={query.format}
            onFormat={(format) => setQuery({ format })}
            onRetried={backToPair}
          />
        )}
        {kind === 'careers' &&
          mode &&
          ready &&
          (both ? (
            <CareerCompare
              key={`${first}|${second}`}
              mode={mode}
              players={[both[0], both[1]]}
              format={query.format}
              onFormat={(format) => setQuery({ format })}
            />
          ) : (
            one.state !== 'error' && two.state !== 'error' && <CareerCompareSkeleton />
          ))}
        {matchupOn && (
          <MatchupResult
            key={`${batId}|${bowlId}`}
            state={matchup}
            batter={nameOf(roles[0] === 'batter' ? one : two)}
            bowler={nameOf(roles[0] === 'batter' ? two : one)}
            format={query.format}
            onFormat={(format) => setQuery({ format })}
            onRetry={() => retry(() => setAttempt((n) => n + 1))}
          />
        )}
      </div>
    </>
  );
}

function MatchupResult({
  state,
  batter,
  bowler,
  format,
  onFormat,
  onRetry,
}: {
  state: MatchupState;
  batter: string;
  bowler: string;
  format: string;
  onFormat: (format: string) => void;
  onRetry: () => void;
}) {
  const [open, setOpen] = useState(false);

  if (state.status === 'error') {
    return (
      <EmptyState
        compact
        icon="refresh"
        title="Couldn’t load their matches"
        action={{ label: 'Try again', onClick: onRetry }}
      />
    );
  }
  if (state.status !== 'ready') {
    const total = state.status === 'loading' ? state.total : null;
    const checked = state.status === 'loading' ? state.checked : 0;
    return (
      <div className={formStyles.card} aria-busy="true">
        <span className={styles.srOnly} role="status">
          Loading the matchup
        </span>
        <p className={styles.progress} aria-hidden="true">
          {total === null
            ? 'Finding the matches they met in'
            : `Reading ${checked} of ${plural(total, 'match', 'matches')}`}
        </p>
        <div className={`${formStyles.stats} ${stagger}`}>
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className={formStyles.skStat} />
          ))}
        </div>
      </div>
    );
  }

  const formats = formatsOf([...state.meetings, ...state.noBalls]);
  const picked = formats.find((f) => formatSlug(f) === format) ?? null;
  const meetings = picked ? state.meetings.filter((m) => m.format === picked) : state.meetings;
  const noBalls = picked ? state.noBalls.filter((m) => m.format === picked).length : state.noBalls.length;
  const s = summarise(meetings);

  const filter = formats.length > 1 && (
    <Segmented
      className={styles.filter}
      label="Format"
      value={picked ? formatSlug(picked) : 'all'}
      options={[{ value: 'all', label: 'All' }, ...formats.map((f) => ({ value: formatSlug(f), label: f }))]}
      onChange={(v) => onFormat(v === 'all' ? '' : v)}
    />
  );

  const gaps = (noBalls > 0 || state.failed > 0) && (
    <p className={styles.gaps}>
      {noBalls > 0 && <span>{plural(noBalls, 'match', 'matches')} without ball-by-ball data</span>}
      {state.failed > 0 && (
        <span className={styles.failed}>
          {plural(state.failed, 'match', 'matches')} couldn’t load
          <button type="button" className={styles.retry} onClick={onRetry}>
            Try again
          </button>
        </span>
      )}
    </p>
  );

  if (!meetings.length && state.failed > 0) {
    return (
      <EmptyState
        compact
        icon="refresh"
        title={`${plural(state.failed, 'match', 'matches')} couldn’t load`}
        action={{ label: 'Try again', onClick: onRetry }}
      />
    );
  }

  if (!meetings.length) {
    return (
      <div className={styles.result}>
        {filter}
        <EmptyState compact icon="ball" title={`${bowler} hasn’t bowled to ${batter} in the matches on record`} />
        {gaps}
      </div>
    );
  }

  const innings = plural(s.innings, 'innings', 'innings');
  const lead =
    s.outs > 0
      ? `${bowler} has dismissed ${batter} ${s.outs === 1 ? 'once' : `${s.outs} times`} in ${innings}`
      : `${batter} hasn’t been dismissed by ${bowler} in ${innings}`;
  const shown = open ? meetings : meetings.slice(0, LIST_OPEN);

  return (
    <div className={styles.result}>
      {filter}
      <div className={formStyles.card}>
        <p className={styles.lead}>{lead}</p>
        <div className={styles.figures}>
          <StatTiles
            stats={[
              ['Runs', s.runs],
              ['Balls', s.balls],
              ['Dismissals', s.outs],
              ['Strike rate', rate(s.strikeRate)],
            ]}
          />
          <StatTiles
            stats={[
              ['Average', rate(s.average)],
              ['Dot balls', s.dotPercent === null ? '—' : `${Math.round(s.dotPercent)}%`],
              ['4s', s.fours],
              ['6s', s.sixes],
            ]}
          />
        </div>
        {gaps}
        <ol className={formStyles.list} aria-label="Match by match">
          {shown.map((m) => (
            <MeetingRow key={m.matchId} meeting={m} />
          ))}
        </ol>
        {meetings.length > LIST_OPEN && (
          <MoreToggle
            open={open}
            count={meetings.length}
            noun={['match', 'matches']}
            onToggle={() => setOpen((o) => !o)}
          />
        )}
      </div>
    </div>
  );
}

function MeetingRow({ meeting: m }: { meeting: Meeting }) {
  const fixture = m.batterTeam && m.bowlerTeam ? `${m.batterTeam} v ${m.bowlerTeam}` : null;
  return (
    <FormRow
      href={`/matches/${m.matchId}`}
      fig={`${m.runs} (${m.balls})`}
      tier="plain"
      title={m.series}
      sub={[fmtDate(m.date), fixture, m.matchLabel, m.innings > 1 ? `${m.innings} innings` : null]
        .filter(Boolean)
        .join(' · ')}
      aside={m.outs > 0 ? <span className={styles.out}>{m.outs > 1 ? `Out ×${m.outs}` : 'Out'}</span> : undefined}
    />
  );
}

function Side({
  slot,
  search,
  exclude,
  inputRef,
  onPick,
  onRemove,
  onRetry,
}: {
  slot: Slot | null;
  /** The search box's placeholder and name: unique on the page, so two batter boxes differ. */
  search: string;
  /** The other side's player, left out of this side's results. */
  exclude: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onPick: (id: string) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
}) {
  if (!slot) {
    return (
      <>
        <span className={styles.well} aria-hidden="true">
          <Icon name="player" size={24} />
        </span>
        <PlayerPicker label={search} exclude={exclude ? [exclude] : []} onPick={onPick} inputRef={inputRef} />
      </>
    );
  }

  const name = slot.state === 'ready' ? slot.profile.name : 'player';
  return (
    <>
      {slot.state === 'ready' ? (
        <>
          <PlayerPortrait name={slot.profile.name} src={slot.profile.image} size="md" />
          <Link {...ON_INTENT} href={`/players/${slot.profile.id}`} className={styles.name}>
            {slot.profile.name}
          </Link>
          {slot.profile.countryShortName && (
            <span className={styles.meta}>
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
          <Skeleton variant="text" width="60" />
        </>
      ) : (
        <>
          <span className={styles.problem}>{slot.state === 'missing' ? 'Player not found' : 'Couldn’t load'}</span>
          {slot.state === 'error' && (
            <button type="button" className={styles.retry} onClick={() => onRetry(slot.id)}>
              Try again
            </button>
          )}
        </>
      )}
      <button type="button" className={styles.remove} aria-label={`Remove ${name}`} onClick={() => onRemove(slot.id)}>
        <Icon name="close" size={16} />
      </button>
    </>
  );
}

export function CompareSkeleton() {
  return (
    <div className={styles.root} role="status" aria-label="Loading">
      <Skeleton className={styles.skFaceoff} />
    </div>
  );
}
