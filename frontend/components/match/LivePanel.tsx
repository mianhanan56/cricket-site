'use client';

import { useMemo } from 'react';
import type { InningsScore, Match, MatchConditions, PlayerOfMatch, Team } from '@/types';
import type { MatchStory } from '@/lib/matchView';
import type { WinSplit } from '@/lib/winProbability';
import { inningsUnderway, type MatchStateView } from '@/lib/matchState';
import type { Crease } from '@/lib/crease';
import type { BallEntry, BallGroup } from '@/lib/balls';
import { legalBalls, matchPulse, pulseTrace, recentInningsBalls } from '@/lib/pulse';
import { wormsAt } from '@/lib/momentum';
import { ballsFrom } from '@/lib/overs';
import MatchPulse from '../live/MatchPulse';
import PulseTrace from '../live/PulseTrace';
import BallTimeline from '../live/BallTimeline';
import MatchEvents from './MatchEvents';
import { PlayerSituations } from './MatchState';
import WinProbability from './WinProbability';
import MomentumGraph from './MomentumGraph';
import PlayerLink from './PlayerLink';
import TopPerformers from './TopPerformers';
import PreStart from './PreStart';
import Skeleton from '../ui/Skeleton';
import { fmtOvers } from './ScorecardPanel';
import mc from './matchCenter.module.scss';
import styles from './LivePanel.module.scss';

function initialsOf(name: string): string {
  const words = name.split(/[\s-]+/).filter(Boolean);
  if (!words.length) return '?';
  return (words[0][0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

function PlayerOfMatchCard({ award, teams }: { award: PlayerOfMatch; teams: Team[] }) {
  const team = teams.find((t) => t.id === award.teamId);
  return (
    <div className={styles.potm}>
      <span className={styles.potmAvatar} aria-hidden="true">
        {initialsOf(award.name)}
      </span>
      <div className={styles.potmBody}>
        <span className={styles.potmLabel}>Player of the match</span>
        <PlayerLink id={award.id} name={award.name} className={styles.potmName} />
        <span className={styles.potmTeam}>{team?.name ?? award.teamShortName}</span>
      </div>
      <dl className={styles.potmFigs}>
        {award.batting && (
          <div>
            <dt>Bat</dt>
            <dd>{award.batting}</dd>
          </div>
        )}
        {award.bowling && (
          <div>
            <dt>Bowl</dt>
            <dd>{award.bowling}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export default function LivePanel({
  match,
  state,
  perOver,
  innings,
  balls,
  story,
  win,
  groups,
  crease,
  conditions,
  pending,
}: {
  match: Match;
  state: MatchStateView;
  perOver: number;
  /** The fetched card, innings order. */
  innings: InningsScore[];
  /** Deliveries, newest first. */
  balls: BallEntry[];
  story: MatchStory | null;
  win: WinSplit | null;
  groups: BallGroup[];
  crease: Crease | null;
  conditions: MatchConditions | null;
  pending: boolean;
}) {
  const live = match.status === 'LIVE';
  const recent = useMemo(() => recentInningsBalls(balls), [balls]);
  const pulseOn = inningsUnderway(state);
  const started = innings.filter((i) => !i.notStarted);
  const current = started[started.length - 1];
  // Read whatever window is in hand (6 balls up); the card's wicket count still vets it.
  const readings = useMemo(() => {
    if (!pulseOn) return null;
    const inHand = legalBalls(recent) + 1;
    return matchPulse(
      recent,
      match.format,
      perOver,
      current ? { ballsBowled: Math.min(ballsFrom(current.overs, perOver), inHand), wickets: current.wickets } : undefined
    );
  }, [pulseOn, recent, match.format, perOver, current]);
  const trace = useMemo(() => pulseTrace(recent), [recent]);
  const worms = useMemo(() => wormsAt(story?.worms ?? [], innings, perOver), [story, innings, perOver]);

  const showLive = live && state.family !== 'upcoming';
  // Nothing on the board and nothing in the feed: the grid would be two empty panels.
  const preStart =
    live &&
    !balls.length &&
    !started.some((i) => i.overs > 0 || i.runs > 0 || i.wickets > 0);

  return (
    <div className={mc.panel}>
      {match.status === 'COMPLETED' && match.playerOfMatch && (
        <section className={mc.block}>
          <PlayerOfMatchCard award={match.playerOfMatch} teams={[match.homeTeam, match.awayTeam]} />
        </section>
      )}

      {match.status === 'COMPLETED' && <TopPerformers innings={innings} />}

      {preStart && !pending && <PreStart match={match} state={state} conditions={conditions} />}

      {showLive && !(preStart && !pending) && (
        <div className={styles.liveGrid}>
          <section className={`${mc.block} ${styles.cellOver}`}>
            <div className={mc.blockHead}>
              <h2 className={mc.blockTitle}>Recent overs</h2>
            </div>
            <div className={mc.surface}>
              {groups.length ? (
                <BallTimeline groups={groups} perOver={perOver} />
              ) : (
                pending ? (
                  <div className={styles.loadingBalls} aria-busy="true" aria-label="Loading recent overs">
                    {Array.from({ length: 6 }, (_, i) => (
                      <Skeleton key={i} variant="circle" size="26" />
                    ))}
                  </div>
                ) : (
                  <p className={styles.muted}>No deliveries yet</p>
                )
              )}
            </div>
          </section>

          {crease && (
            <section className={`${mc.block} ${styles.cellCrease}`}>
              <div className={mc.blockHead}>
                <h2 className={mc.blockTitle}>At the crease</h2>
              </div>
              <div className={styles.crease}>
                {crease.batsmen.map(({ line, onStrike }) => (
                  <div key={line.playerId} className={`${styles.person} ${onStrike ? styles.onStrike : ''}`}>
                    <span className={styles.role}>{onStrike ? 'On strike' : 'Batting'} · {crease.battingTeam}</span>
                    <PlayerLink id={line.playerId} name={line.name} className={styles.personName} />
                    <span className={styles.personFig}>
                      <strong>{line.runs}</strong>
                      <span>({line.balls})</span>
                    </span>
                    <dl className={styles.personStats}>
                      <div>
                        <dt>4s</dt>
                        <dd>{line.fours}</dd>
                      </div>
                      <div>
                        <dt>6s</dt>
                        <dd>{line.sixes}</dd>
                      </div>
                      <div>
                        <dt>SR</dt>
                        <dd>{line.strikeRate.toFixed(1)}</dd>
                      </div>
                    </dl>
                  </div>
                ))}
                {crease.bowler && (
                  <div className={styles.person}>
                    <span className={styles.role}>Bowling · {crease.fieldingTeam}</span>
                    <PlayerLink id={crease.bowler.playerId} name={crease.bowler.name} className={styles.personName} />
                    <span className={styles.personFig}>
                      <strong>
                        {crease.bowler.wickets}-{crease.bowler.runs}
                      </strong>
                      <span>({fmtOvers(crease.bowler.overs, perOver)})</span>
                    </span>
                    <dl className={styles.personStats}>
                      <div>
                        <dt>M</dt>
                        <dd>{crease.bowler.maidens}</dd>
                      </div>
                      <div>
                        <dt>Econ</dt>
                        <dd>{crease.bowler.economy.toFixed(2)}</dd>
                      </div>
                    </dl>
                  </div>
                )}
              </div>
            </section>
          )}

          <section className={`${mc.block} ${styles.cellPulse}`}>
            <div className={mc.blockHead}>
              <h2 className={mc.blockTitle}>Live pulse</h2>
            </div>
            <div className={mc.surface}>
              {readings ? (
                <>
                  <PulseTrace points={trace} label={`Last ${recent.length} deliveries`} still={!state.alive} />
                  <MatchPulse readings={readings} />
                </>
              ) : (
                pending ? (
                  <div className={styles.loadingPulse} aria-busy="true" aria-label="Loading the pulse">
                    <Skeleton variant="block" />
                    <Skeleton variant="body" width="80" />
                    <Skeleton variant="body" width="60" />
                  </div>
                ) : (
                  <p className={styles.muted}>Waiting for deliveries</p>
                )
              )}
            </div>
          </section>
        </div>
      )}

      {showLive && win && (
        <section className={mc.block}>
          <div className={mc.blockHead}>
            <h2 className={mc.blockTitle}>Win probability</h2>
          </div>
          <div className={mc.surface}>
            <WinProbability match={match} win={win} />
          </div>
        </section>
      )}

      {worms.length > 0 && (
        <section className={mc.block}>
          <div className={mc.blockHead}>
            <h2 className={mc.blockTitle}>Match graph</h2>
          </div>
          <div className={mc.surface}>
            <MomentumGraph worms={worms} perOver={perOver} format={match.format} moments={story?.moments ?? []} ballLimit={story?.ballLimit ?? null} />
          </div>
        </section>
      )}

      <section className={mc.block}>
        <div className={mc.blockHead}>
          <h2 className={mc.blockTitle}>Key moments</h2>
        </div>
        <div className={mc.surface}>
          <MatchEvents events={story?.keyMoments ?? []} pending={pending} limit={10} />
          <PlayerSituations innings={innings} />
        </div>
      </section>
    </div>
  );
}
