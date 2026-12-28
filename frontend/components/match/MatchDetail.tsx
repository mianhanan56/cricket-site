'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { FeedNote, HeadToHead, InningsScore, Match, OverSummary, PointsTableGroup, SeriesLeaders } from '@/types';
import {
  IDLE_INTERVAL_MS,
  useApiCommentaryHistory,
  useApiMatch,
  useApiMatchExtras,
  useApiMatchSquads,
} from '@/hooks/useApiMatches';
import { useSeriesLeaders } from '@/hooks/useSeriesLeaders';
import { useMatchQuiz } from '@/hooks/useMatchQuiz';
import { MATCH_TAB_KEYS, type MatchTab } from '@/lib/tabs';
import { pickParam } from '@/lib/queryParams';
import { useLiveStatus } from '@/lib/live/socket';
import { DEFAULT_BALLS_PER_OVER, formatProgressShort } from '@/lib/overs';
import { battedInnings, formatTeamScore, inningsFor, withCard } from '@/lib/innings';
import { creaseContext, matchSituation, type MatchSituation } from '@/lib/situation';
import { isStaleStoppage, attributeResult, seedNames, type NameSeed } from '@/lib/api';
import { inningsUnderway, matchStateOf } from '@/lib/matchState';
import { quizKind } from '@/lib/quiz';
import { breakFromFeed } from '@/lib/feedBreak';
import { inningsProgress, liveEquation, targetFromFeed, withoutMistakenClose } from '@/lib/telemetry';
import { creaseFromCard } from '@/lib/crease';
import { dedupeDeliveries, groupBalls, reachedByCard, toBallEntry, type BallEntry } from '@/lib/balls';
import { mergeFeedItems } from '@/lib/live/frames';
import { useActiveInView, useScrollFade } from '@/hooks/useScrollFade';
import PointsTable from '../series/PointsTable';
import { SeriesLeadersBoard, rankedLeaders } from '../series/SeriesLeaders';
import BackButton from '../ui/BackButton';
import FollowButton from '../follow/FollowButton';
import StateChip from '../live/StateChip';
import Ticker from '../live/Ticker';
import ScoreHeader, { type ScoreParts } from './ScoreHeader';
import LivePanel from './LivePanel';
import ScorecardPanel from './ScorecardPanel';
import CommentaryFeed from './CommentaryFeed';
import InfoPanel from './InfoPanel';
import QuizPanel from './QuizPanel';
import { regulationInnings } from './inningsView';
import { useChaseTarget } from './useChaseTarget';
import mc from './matchCenter.module.scss';
import styles from './MatchDetail.module.scss';

type TabKey = MatchTab;

const MAX_COMMENTARY = 60;
// Three overs of recent balls — two is too short to read the shape of a spell.
const MAX_DOTS = 18;
const RECENT_OVERS = 3;

const NO_SITUATION: MatchSituation = { margin: null, followOn: null, target: null };

// "287/4"; once a Test side bats again, its earlier innings ("462") ride in front of the latest.
function scoreParts(list: InningsScore[], perOver: number, multiInnings: boolean): ScoreParts | null {
  const batted = battedInnings(list);
  if (!batted.length) return null;
  return {
    runs: formatTeamScore(batted.slice(-1), multiInnings),
    earlier: batted.length > 1 ? formatTeamScore(batted.slice(0, -1), true) : null,
    overs: formatProgressShort(batted[batted.length - 1].overs, perOver),
  };
}

export default function MatchDetail({
  matchId,
  initial,
  preview = false,
  headToHead,
  seriesTable,
  seriesLeaders,
  initialCard,
  initialNames,
}: {
  matchId: string;
  initial: Match;
  /** The card read on the server, so the first HTML carries it. */
  initialCard?: InningsScore[] | null;
  /** The names behind `initialCard`, held before the first poll so it asks for none. */
  initialNames?: NameSeed;
  /** A scheduled fixture with no upstream key yet — nothing match-keyed exists upstream. */
  preview?: boolean;
  headToHead?: HeadToHead | null;
  seriesTable?: PointsTableGroup[];
  /** The series' leaders, for the Stats tab; null where the upstream has none yet. */
  seriesLeaders?: SeriesLeaders | null;
}) {
  useState(() => seedNames(initialNames));
  const [match, setMatch] = useState<Match>(() => withCard(initial, initialCard ?? undefined));
  // Offered only once questions exist, so a match the model can't quiz never shows an empty tab.
  // The clock only gates a fetch, never markup, so reading it in render can't break hydration.
  const quiz = useMatchQuiz(matchId, preview ? null : quizKind(match, Date.now()));
  const hasSummary = !preview && initial.status !== 'UPCOMING';
  const defaultTab: TabKey = hasSummary ? 'live' : 'info';
  const [picked, setPicked] = useState<TabKey>(defaultTab);
  // The page is static, so a shared ?tab= is read once mounted.
  useEffect(() => {
    const fromUrl = pickParam<TabKey | ''>(new URLSearchParams(window.location.search).get('tab'), MATCH_TAB_KEYS, '');
    if (fromUrl) setPicked(fromUrl);
  }, []);
  // The polled status, not the first render's: a page opened before the start gains Live once play begins.
  const offered: Record<TabKey, boolean> = {
    live: !preview && match.status !== 'UPCOMING',
    scorecard: true,
    commentary: true,
    info: true,
    table: Boolean(seriesTable?.length),
    stats: Boolean(seriesLeaders && rankedLeaders(seriesLeaders).length),
    quiz: Boolean(quiz),
  };
  // A shared ?tab= this match has no section for (no table, not started) opens the default.
  const tab: TabKey = offered[picked] ? picked : defaultTab;

  const [commentary, setCommentary] = useState<BallEntry[]>(() =>
    (initial.scorecard?.commentary ?? []).map(toBallEntry).reverse()
  );
  const [dots, setDots] = useState<BallEntry[]>(() =>
    (initial.scorecard?.commentary ?? []).map(toBallEntry).slice(-MAX_DOTS)
  );

  const isLive = match.status === 'LIVE';

  // Polling is not gated on LIVE: a page opened before the toss has to keep
  // asking to learn the match has started. Status sets the cadence; a finished
  // match stops once its result line is in, which can land after the finish.
  const { match: polled, lastUpdated, error: listError } = useApiMatch(matchId, {
    initial,
    enabled: !preview && (match.status !== 'COMPLETED' || !match.result),
    intervalMs: isLive ? undefined : IDLE_INTERVAL_MS,
  });

  const extrasEnabled = !preview && match.status !== 'UPCOMING';
  const apiExtras = useApiMatchExtras(matchId, {
    enabled: extrasEnabled,
    // A finished card is final: fetch once, then stop.
    repeat: isLive,
    ballsPerOver: match.ballsPerOver,
    status: match.status,
    initialInnings: initialCard ?? undefined,
    // The newest over is enough: the innings' depth comes from the history read, in parallel.
    wholeOver: true,
    // Not `match`, whose innings are already the card's.
    listInnings: (polled ?? initial).scorecard?.innings,
  });
  const extrasPending = extrasEnabled && !apiExtras.loaded;

  const squadsEnabled = !preview;
  const { squads: squadsByTeam, bench: benchByTeam, conditions, loaded: squadsLoaded } = useApiMatchSquads(matchId, {
    enabled: squadsEnabled,
  });
  const squads = useMemo(() => {
    const home = squadsByTeam[match.homeTeam.id] ?? match.squads?.home ?? [];
    const away = squadsByTeam[match.awayTeam.id] ?? match.squads?.away ?? [];
    if (!home.length && !away.length) return null;
    const bench = { home: benchByTeam[match.homeTeam.id] ?? [], away: benchByTeam[match.awayTeam.id] ?? [] };
    return bench.home.length || bench.away.length ? { home, away, bench } : { home, away };
  }, [squadsByTeam, benchByTeam, match.homeTeam.id, match.awayTeam.id, match.squads]);
  // Placeholders only before the toss, where the list is the tallest thing on the tab.
  const squadsPending = squadsEnabled && match.status === 'UPCOMING' && !squadsLoaded && !squads;

  // The upstream card is a complete card each poll, not a delta.
  // The list poll carries no squads; a fixture's series squads came with the page and must outlive it.
  useEffect(() => {
    if (!polled) return;
    setMatch((prev) => {
      const next = withCard(polled, apiExtras.innings.length ? apiExtras.innings : undefined);
      return next.squads || !prev.squads ? next : { ...next, squads: prev.squads };
    });
  }, [polled, apiExtras.innings]);

  useEffect(() => {
    if (!apiExtras.commentary.length) return;
    const entries = apiExtras.commentary.map(toBallEntry);
    setCommentary(entries.slice(0, MAX_COMMENTARY));
    setDots([...entries].reverse().slice(-MAX_DOTS));
  }, [apiExtras.commentary]);

  const isConnected = Boolean(lastUpdated);
  const liveStatus = useLiveStatus();
  // Both routes down: the score on screen is the last one known, and says so.
  const interrupted = isLive && Boolean(listError) && liveStatus !== 'open';
  const innings = match.scorecard?.innings ?? [];
  const perOver = match.ballsPerOver || DEFAULT_BALLS_PER_OVER;

  // The upstream latches break codes after play resumes; this page holds the freshest
  // score and the last ball's time, so it is best placed to drop a stale one.
  // The clock is the poll's own, not Date.now(), to keep hydration stable.
  const note =
    match.note &&
    isStaleStoppage(match.note, {
      innings,
      format: match.format,
      perOver,
      lastBallAt: commentary[0]?.timestamp ?? null,
      now: lastUpdated?.getTime() ?? null,
    })
      ? null
      : match.note;
  // An interval the commentary has just called, which the list feed cannot report fresh.
  // A stoppage the list does report as stopping play (rain, stumps) still wins over it.
  const feedBreak = isLive ? breakFromFeed(apiExtras.events, commentary[0]?.timestamp) : null;
  const listStoppage = Boolean(note?.paused && note.kind !== 'BREAK');
  const state = matchStateOf(match, feedBreak && !listStoppage ? feedBreak : note);

  const multiInnings = match.format === 'TEST';
  const scored = innings.length > 2 && !multiInnings
    ? { ...match, scorecard: { ...match.scorecard, innings: regulationInnings(innings, match.format) } }
    : match;
  const homeScore = scoreParts(inningsFor(scored, match.homeTeam), perOver, multiInnings);
  const awayScore = scoreParts(inningsFor(scored, match.awayTeam), perOver, multiInnings);

  const cardDots = useMemo(
    () => (isLive ? reachedByCard(dots, apiExtras.innings, perOver) : dots),
    [isLive, dots, apiExtras.innings, perOver]
  );
  // Not while play is stopped: the newest delivery then belongs to an innings that has ended.
  const lastBall = isLive && state.alive ? cardDots[cardDots.length - 1] ?? null : null;

  const situation = useMemo(
    () => (isLive ? matchSituation(match, apiExtras.innings) : NO_SITUATION),
    [isLive, match, apiExtras.innings]
  );
  const stand = useMemo(
    () => (isLive ? creaseContext(apiExtras.innings) : { partnership: null, lastWicket: null }),
    [isLive, apiExtras.innings]
  );
  const crease = useMemo(
    () => (isLive ? creaseFromCard(match, apiExtras.innings, lastBall?.text ?? null) : null),
    [isLive, match, apiExtras.innings, lastBall]
  );

  // The innings in play: the feed's newest ball, else the last one either card has started.
  const startedInnings = (apiExtras.innings.length ? apiExtras.innings : innings).filter((i) => !i.notStarted).length;
  const inningInPlay = commentary[0]?.inning ?? (startedInnings ? startedInnings - 1 : null);
  const history = useApiCommentaryHistory(matchId, {
    enabled: !preview && (tab === 'commentary' || tab === 'live') && match.status !== 'UPCOMING',
    inning: inningInPlay,
  });

  // Mapped once per history read, not on every live feed update.
  const historyEntries = useMemo(() => history.balls.map(toBallEntry), [history.balls]);

  // Ordered by innings, over, ball — not by id, which can fall back to "64.3".
  const feedBalls = useMemo(() => {
    const byId = new Map<string, BallEntry>();
    for (const b of commentary) byId.set(b.id, b);
    for (const b of historyEntries) byId.set(b.id, b);
    const sorted = dedupeDeliveries([...byId.values()]).sort((a, b) => (b.inning ?? 0) - (a.inning ?? 0) || b.over - a.over || b.ball - a.ball);
    return isLive ? reachedByCard(sorted, apiExtras.innings, perOver) : sorted;
  }, [commentary, historyEntries, isLive, apiExtras.innings, perOver]);

  const feedOvers = useMemo(() => {
    const byId = new Map<string, OverSummary>();
    for (const o of apiExtras.overs) byId.set(o.id, o);
    for (const o of history.overs) byId.set(o.id, o);
    return [...byId.values()].sort((a, b) => b.inning - a.inning || b.over - a.over);
  }, [apiExtras.overs, history.overs]);

  const heldBalls = useMemo(
    () => mergeFeedItems(history.balls, apiExtras.commentary, Infinity),
    [history.balls, apiExtras.commentary]
  );
  const feedNotes = useMemo(() => {
    const byId = new Map<string, FeedNote>();
    for (const n of apiExtras.notes) byId.set(n.id, n);
    for (const n of history.notes) byId.set(n.id, n);
    return withoutMistakenClose([...byId.values()], heldBalls);
  }, [apiExtras.notes, history.notes, heldBalls]);

  const feedEvents = useMemo(
    () => withoutMistakenClose(mergeFeedItems(history.events, apiExtras.events, Infinity), heldBalls),
    [apiExtras.events, history.events, heldBalls]
  );

  const chasing = isLive && !multiInnings && apiExtras.innings.filter((i) => !i.notStarted).length === 2 ? 1 : null;
  const chaseRows = useChaseTarget(matchId, chasing);
  // Rates and crease read the fetched card — only it returns innings in innings order.
  const revised = useMemo(
    () => (isLive ? targetFromFeed([...feedEvents, ...withoutMistakenClose(chaseRows, heldBalls)]) : null),
    [isLive, feedEvents, chaseRows, heldBalls]
  );
  const eq = useMemo(
    () => (isLive ? liveEquation(match, apiExtras.innings.length ? apiExtras.innings : undefined, revised) : null),
    [isLive, match, apiExtras.innings, revised]
  );

  // The Live tab's strip: the innings' last three overs, from the whole feed rather than its newest page.
  const recentBalls = useMemo(() => {
    const inning = feedBalls[0]?.inning;
    const chrono = feedBalls.filter((b) => b.inning === inning).reverse();
    const overs = [...new Set(chrono.map((b) => b.over))].slice(-RECENT_OVERS);
    return chrono.filter((b) => overs.includes(b.over));
  }, [feedBalls]);
  const ballGroups = useMemo(
    () => groupBalls(recentBalls.length ? recentBalls : cardDots, perOver, feedBalls, state.alive),
    [recentBalls, cardDots, perOver, feedBalls, state.alive]
  );

  const winnerId =
    match.status === 'COMPLETED' ? attributeResult(match.result, match.homeTeam, match.awayTeam).winnerKey : null;
  // Nobody is in at stumps, so no side carries the batting mark.
  const battingId = state.key === 'STUMPS' ? null : eq?.battingTeam.id ?? null;

  const leaders = useSeriesLeaders(match.series.id, seriesLeaders ?? null, tab === 'stats');
  const hasTable = offered.table;
  const hasStats = Boolean(leaders && rankedLeaders(leaders).length);
  const tabs: Array<{ key: TabKey; label: string }> = [
    ...(offered.live ? [{ key: 'live' as const, label: isLive ? 'Live' : 'Summary' }] : []),
    { key: 'scorecard', label: 'Scorecard' },
    { key: 'commentary', label: 'Commentary' },
    { key: 'info', label: match.status === 'UPCOMING' ? 'Preview' : 'Info' },
    ...(hasTable ? [{ key: 'table' as const, label: 'Points table' }] : []),
    ...(hasStats ? [{ key: 'stats' as const, label: 'Stats' }] : []),
    ...(quiz ? [{ key: 'quiz' as const, label: 'Quiz' }] : []),
  ];

  // The rail carries the score once the header has scrolled away.
  const headerRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => setCompact(!e.isIntersecting), { rootMargin: '-60px 0px 0px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // Each list poll hands back new team objects; held by id so the commentary feed's memo can skip.
  const sides = useMemo(
    () => ({ home: match.homeTeam, away: match.awayTeam }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [match.homeTeam.id, match.awayTeam.id]
  );
  const railInn = eq?.innings;
  const panelRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  useScrollFade(tabsRef);
  useActiveInView(tabsRef, `${tab}|${tabs.length}`);
  const railRef = useRef<HTMLElement>(null);
  const show = (next: TabKey) => {
    setPicked(next);
    // replaceState, not the router: a navigation would re-render the page on the server.
    const url = new URL(window.location.href);
    if (next === defaultTab) url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    window.history.replaceState(window.history.state, '', url);
  };
  const pick = (next: TabKey) => {
    show(next);
    const panel = panelRef.current;
    const rail = railRef.current;
    if (!compact || !panel || !rail) return;
    // Panel top just under the stuck rail, so the rail stays where it is.
    const gap = panel.getBoundingClientRect().top - rail.getBoundingClientRect().bottom;
    window.scrollBy({ top: gap });
  };

  const onTabKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.key === tab);
    const to =
      e.key === 'ArrowRight' ? (at + 1) % tabs.length
      : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length
      : e.key === 'Home' ? 0
      : e.key === 'End' ? tabs.length - 1
      : -1;
    if (to < 0) return;
    e.preventDefault();
    pick(tabs[to].key);
    tabsRef.current?.querySelector<HTMLButtonElement>(`#match-tab-${tabs[to].key}`)?.focus();
  };

  return (
    <div className={styles.page}>
      <div className={styles.topbar}>
        <BackButton />
        <div className={styles.follows}>
          <FollowButton kind="teams" label={match.homeTeam.shortName} entity={{ id: match.homeTeam.id, name: match.homeTeam.name, shortName: match.homeTeam.shortName, logo: match.homeTeam.logo }} />
          <FollowButton kind="teams" label={match.awayTeam.shortName} entity={{ id: match.awayTeam.id, name: match.awayTeam.name, shortName: match.awayTeam.shortName, logo: match.awayTeam.logo }} />
        </div>
      </div>

      <div ref={headerRef}>
        <ScoreHeader
          match={match}
          state={state}
          home={homeScore}
          away={awayScore}
          battingId={battingId}
          winnerId={winnerId}
          lastBall={lastBall}
          eq={eq}
          situation={situation}
          stand={stand}
          progress={state.alive ? inningsProgress(match, apiExtras.innings.length ? apiExtras.innings : undefined, revised) : null}
          connecting={isLive && !isConnected && !apiExtras.fetchedAt}
          interrupted={interrupted}
          perOver={perOver}
          nextPlay={conditions?.nextPlay}
        />
      </div>

      <nav ref={railRef} className={`${styles.rail} ${compact ? styles.railCompact : ''}`} aria-label="Match sections">
        <div ref={tabsRef} className={styles.tabs} role="tablist" onKeyDown={onTabKey}>
          {tabs.map((t) => (
            <button
              key={t.key}
              id={`match-tab-${t.key}`}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              aria-controls="match-panel"
              tabIndex={tab === t.key ? 0 : -1}
              className={`${styles.tab} ${tab === t.key ? styles.active : ''}`}
              onClick={() => pick(t.key)}
            >
              {t.key === 'live' && isLive && state.key !== 'STUMPS' && <span className={styles.liveDot} aria-hidden="true" />}
              {t.label}
            </button>
          ))}
        </div>
        {/* After the tabs, so its arrival never moves them under the pointer. */}
        {compact && (
          <span className={styles.mini} aria-hidden="true">
            <StateChip state={state} />
            <span className={styles.miniTeams}>
              {match.homeTeam.shortName} v {match.awayTeam.shortName}
            </span>
            {railInn && (
              <span className={styles.miniScore}>
                <Ticker value={`${railInn.runs}/${railInn.wickets}`} />
                <small>{formatProgressShort(railInn.overs, perOver)}</small>
              </span>
            )}
          </span>
        )}
      </nav>

      {/* While the rail is stuck, a short tab must not let the page clamp and bring the header back. */}
      <div
        ref={panelRef}
        id="match-panel"
        role="tabpanel"
        aria-labelledby={`match-tab-${tab}`}
        className={`${styles.panelAnchor} ${compact ? styles.panelHold : ''}`}
      >
        {tab === 'live' && (
          <LivePanel
            match={match}
            state={state}
            perOver={perOver}
            innings={apiExtras.innings}
            balls={feedBalls}
            overs={feedOvers}
            events={feedEvents}
            revised={revised}
            groups={ballGroups}
            crease={crease}
            conditions={conditions}
            pending={extrasPending}
            history={history}
          />
        )}
        {tab === 'scorecard' && (
          <ScorecardPanel
            match={match}
            innings={innings}
            squads={squads}
            pending={extrasPending}
            underway={isLive && inningsUnderway(state)}
            strikerId={crease?.batsmen.find((b) => b.onStrike)?.line.playerId ?? null}
            onShowSquads={() => show('info')}
          />
        )}
        {tab === 'commentary' && (
          <CommentaryFeed
            balls={feedBalls}
            summaries={feedOvers}
            notes={feedNotes}
            format={match.format}
            homeTeam={sides.home}
            awayTeam={sides.away}
            squads={squads}
            pending={extrasPending || (history.loading && !feedBalls.length)}
            loadingMore={history.loading}
            exhausted={history.exhausted}
            onLoadMore={history.loadMore}
          />
        )}
        {tab === 'info' && (
          <InfoPanel
            match={match}
            events={feedEvents}
            squads={squads}
            squadsPending={squadsPending}
            conditions={conditions}
            headToHead={headToHead}
          />
        )}
        {tab === 'table' && seriesTable && (
          <div className={mc.panel}>
            <PointsTable groups={seriesTable} highlight={[match.homeTeam.id, match.awayTeam.id]} />
          </div>
        )}
        {tab === 'stats' && leaders && (
          <div className={mc.panel}>
            <SeriesLeadersBoard leaders={leaders} seriesId={match.series.id} />
          </div>
        )}
        {tab === 'quiz' && quiz && <QuizPanel key={quiz.generatedAt} quiz={quiz} />}
      </div>
    </div>
  );
}
