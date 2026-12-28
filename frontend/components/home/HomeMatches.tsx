'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Match } from '@/types';
import { useApiMatches } from '@/hooks/useApiMatches';
import { useFixturesAhead } from '@/hooks/useFixturesAhead';
import { useSeriesTotals } from '@/hooks/useSeriesTotals';
import { useQueryTabs } from '@/hooks/useQueryTabs';
import {
  MATCH_TYPE_KEY_OPTIONS,
  MATCH_TYPE_OPTIONS,
  filterByMatchType,
  matchTypeKey,
  parseMatchType,
  type MatchType,
} from '@/lib/matchType';
import type { HomeTab } from '@/lib/tabs';
import { HOME_QUERY_DEFAULTS, readHomeQuery } from '@/lib/urlFilters';
import { rankLive } from '@/lib/featured';
import { isAtStumps, isLiveNow } from '@/lib/matchState';
import { useFollows } from '@/lib/follows';
import { seedNames, seriesFromMatches, type NameSeed } from '@/lib/api';
import { readerZone } from '@/lib/datetime';
import { dayKeyIn } from '@/lib/fixtureDays';
import { SeriesList } from '../series/SeriesFilter';
import LiveHero, { type HeroSeed } from './LiveHero';
import NextUpHero from './NextUpHero';
import ScoreTicker from './ScoreTicker';
import UpcomingRail from './UpcomingRail';
import ResultList from './ResultList';
import MyCricketBand, { FollowPrompt } from './MyCricketBand';
import QuizCard from './QuizCard';
import MatchGrid from './MatchGrid';
import Segmented from '../ui/Segmented';
import FilterSheet from '../ui/FilterSheet';
import EmptyState from '../ui/EmptyState';
import ErrorState from '../ui/ErrorState';
import { SectionHead } from '../ui/Section';
import { HeroSkeleton, BoardSkeleton } from './HomeSkeleton';
import styles from './HomeMatches.module.scss';

const FINISHED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SERIES_PREVIEW = 4;
const STAGE_GRACE_MS = 60_000;
const ALL_PREVIEW = 12;

export interface HomeMatchesProps {
  /** Server-rendered seed for the live poll. */
  initialMatches?: Match[];
  initialNames?: NameSeed;
  initialHero?: HeroSeed | null;
}

export default function HomeMatches({ initialMatches, initialNames, initialHero }: HomeMatchesProps) {
  // Before the first poll (an effect), so the list's refresh finds every name held.
  useState(() => {
    seedNames(initialNames);
    seedNames(initialHero?.names);
  });
  const { matches, isLoading, error, refresh, isRefreshing } = useApiMatches({ initial: initialMatches });
  const follows = useFollows();
  const [{ tab: picked, type: typeKey }, setQuery] = useQueryTabs(HOME_QUERY_DEFAULTS, { type: 'all' }, readHomeQuery);
  const type = parseMatchType(typeKey);
  const [featuredId, setFeaturedId] = useState<string | null>(null);

  const scoped = useMemo(() => filterByMatchType(matches, type), [matches, type]);
  const followedTeams = useMemo(() => new Set(follows.teams.map((t) => t.id)), [follows.teams]);

  // Play that is on, or resumes today. A multi-day match at stumps is in All only until the next day starts.
  const liveList = useMemo(
    () =>
      rankLive(
        scoped.filter(isLiveNow),
        followedTeams
      ),
    [scoped, followedTeams]
  );
  const stumpsList = useMemo(() => scoped.filter(isAtStumps), [scoped]);

  // The schedule is only read for what shows it: the Upcoming and All tabs, or the next-up stage with nothing live.
  const needsSchedule = matches.length > 0 && (!liveList.length || picked === 'upcoming' || picked === 'all');
  const { fixtures: ahead, loadMore, hasMore } = useFixturesAhead(needsSchedule);

  // Schedule rows the feed has no copy of. While more pages can be read, the last day read is only partly read.
  // The schedule is only read in the browser, so the reader's zone is safe here.
  const missing = useMemo(() => {
    if (!ahead.length) return [];
    const inFeed = new Set(matches.map((m) => m.id));
    const zone = readerZone();
    const lastRead = Math.max(...ahead.map((f) => +new Date(f.startTime)));
    const cut = hasMore ? dayKeyIn(new Date(lastRead), zone) : null;
    return filterByMatchType(
      ahead.filter(
        (f) => f.status === 'UPCOMING' && !inFeed.has(f.id) && (cut === null || dayKeyIn(f.startTime, zone) < cut)
      ),
      type
    );
  }, [matches, ahead, type, hasMore]);

  const { upcomingList, finishedList } = useMemo(() => {
    const now = Date.now();
    return {
      upcomingList: [...scoped.filter((m) => m.status === 'UPCOMING'), ...missing].sort(
        (a, b) => +new Date(a.startTime) - +new Date(b.startTime)
      ),
      finishedList: scoped
        .filter((m) => m.status === 'COMPLETED' && now - +new Date(m.startTime) <= FINISHED_WINDOW_MS)
        .sort((a, b) => +new Date(b.startTime) - +new Date(a.startTime)),
    };
  }, [scoped, missing]);

  // The stage holds its match until the reader picks another or it stops being live: a re-rank
  // (a break, a wicket elsewhere) must not swap the card being read. A poll that briefly
  // leaves it out keeps the last copy rather than handing the stage to the next match.
  const lastFeatured = useRef<{ match: Match; seen: number } | null>(null);
  const pinnedGone = Boolean(featuredId) && !matches.some((m) => m.id === featuredId);
  const held = lastFeatured.current;
  const featured =
    liveList.find((m) => m.id === featuredId) ??
    (pinnedGone && held?.match.id === featuredId && Date.now() - held.seen < STAGE_GRACE_MS ? held.match : null) ??
    liveList[0] ??
    null;
  // Seen while the poll lists it; an unchanged match keeps its object, so identity alone can't say so.
  if (featured && (featured !== held?.match || liveList.includes(featured)))
    lastFeatured.current = { match: featured, seen: Date.now() };
  if (featured && featured.id !== featuredId) setFeaturedId(featured.id);
  // Only for the first stage: coming back to that match later, the page's copy is old news.
  const heroSeed = useRef(initialHero);
  if (heroSeed.current && featured?.id !== heroSeed.current.id) heroSeed.current = null;

  // With nothing live the page still has a job: the competitions under way.
  const ongoingSeries = useMemo(
    () => (featured ? [] : seriesFromMatches(scoped).filter((s) => s.status === 'LIVE').slice(0, SERIES_PREVIEW)),
    [featured, scoped]
  );
  const seriesTotals = useSeriesTotals(ongoingSeries, matches);

  // The three tabs plus matches at stumps, which no other tab lists.
  const allList = useMemo(
    () => [...liveList, ...stumpsList, ...upcomingList, ...finishedList],
    [liveList, stumpsList, upcomingList, finishedList]
  );

  // With no tab in the URL, open on what's happening: live if anything is, else what's next.
  // Fixed once the feed first answers, so a match ending doesn't pull the page to another tab.
  const [landing, setLanding] = useState<HomeTab | null>(null);
  if (!landing && matches.length) setLanding(liveList.length ? 'live' : upcomingList.length ? 'upcoming' : 'all');
  const tab: HomeTab = picked || landing || 'live';
  const setTab = (next: HomeTab) => setQuery({ tab: next });

  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || tab !== 'upcoming' || !hasMore) return;
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && loadMore(), {
      rootMargin: '600px 0px',
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [tab, hasMore, loadMore]);

  const typeNote = type === 'ALL' ? '' : `${type.toLowerCase()} `;
  const hasData = matches.length > 0;
  // Before the feed answers there is nothing to count, and 0 would read as a fact.
  const count = (n: number) => (hasData || (!isLoading && !error) ? n : undefined);

  return (
    <>
      <div className={styles.stage}>
        {isLoading && !hasData ? (
          <HeroSkeleton />
        ) : error && !hasData ? (
          <ErrorState onRetry={refresh} retrying={isRefreshing} />
        ) : featured ? (
          <LiveHero
            key={featured.id}
            match={featured}
            seed={heroSeed.current ?? undefined}
            switcher={
              liveList.length > 1 ? (
                <ScoreTicker matches={liveList} activeId={featured.id} onSelect={setFeaturedId} />
              ) : undefined
            }
          />
        ) : upcomingList[0] ? (
          <NextUpHero match={upcomingList[0]} />
        ) : (
          <EmptyState
            icon="live"
            title={`No ${typeNote}cricket on right now`}
          />
        )}
      </div>

      <MyCricketBand matches={matches} />

      <section className={styles.board} aria-labelledby="board-title">
        <div className={styles.boardHead}>
          <h2 id="board-title" className={styles.boardTitle}>
            Matches
          </h2>
          <Segmented
            label="Match type"
            size="sm"
            value={type}
            options={MATCH_TYPE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(next: MatchType) => setQuery({ type: matchTypeKey(next) })}
            className={styles.typeFilter}
          />
          <FilterSheet
            groups={() => [{ key: 'type', label: 'Competition', options: MATCH_TYPE_KEY_OPTIONS }]}
            value={{ type: matchTypeKey(type) }}
            defaults={{ type: 'all' }}
            onApply={(next) => setQuery(next)}
            className={styles.mobileFilter}
          />
          <Segmented
            label="Match status"
            value={tab}
            options={[
              { value: 'live', label: 'Live', count: count(liveList.length), live: liveList.length > 0 },
              { value: 'upcoming', label: 'Upcoming', count: count(upcomingList.length) },
              { value: 'finished', label: 'Results', count: count(finishedList.length) },
              { value: 'all', label: 'All', count: count(allList.length) },
            ]}
            onChange={setTab}
            fill
            className={styles.tabs}
          />
        </div>

        {(isLoading || error) && !hasData ? (
          <BoardSkeleton />
        ) : tab === 'live' ? (
          liveList.length ? (
            <MatchGrid matches={liveList} label="Live matches" />
          ) : (
            <EmptyState
              icon="live"
              title={`No ${typeNote}matches live right now`}
              action={upcomingList.length ? { label: 'See what’s next', onClick: () => setTab('upcoming') } : undefined}
              secondary={stumpsList.length ? { label: 'Matches at stumps', onClick: () => setTab('all') } : undefined}
            />
          )
        ) : tab === 'upcoming' ? (
          upcomingList.length ? (
            <>
              <UpcomingRail matches={upcomingList} timeline />
              {hasMore && <div ref={sentinelRef} aria-hidden="true" />}
            </>
          ) : (
            <EmptyState icon="calendar" title={`No ${typeNote}upcoming matches in the feed`} action={{ label: 'Open fixtures', href: '/fixtures' }} />
          )
        ) : tab === 'finished' ? (
          finishedList.length ? (
            <ResultList matches={finishedList} />
          ) : (
            <EmptyState icon="flag" title={`No ${typeNote}results this week`} />
          )
        ) : allList.length ? (
          <MatchGrid matches={allList} label="All matches" limit={ALL_PREVIEW} />
        ) : (
          <EmptyState icon="signal" title={`No ${typeNote}matches listed right now`} />
        )}
      </section>

      <FollowPrompt />

      <QuizCard matches={matches} followed={followedTeams} />

      {seriesTotals && seriesTotals.length > 0 && (
        <section className={styles.board} aria-labelledby="series-title">
          <SectionHead id="series-title" title="Series in progress" action={{ href: '/series', label: 'All series' }} />
          <SeriesList series={seriesTotals} />
        </section>
      )}
    </>
  );
}
