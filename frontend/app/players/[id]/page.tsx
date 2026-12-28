import { Suspense, cache } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { PlayerProfile } from '@/types';
import { getApiPlayerPage, isRejectedRequest, teamLogoUrl, withFreshForm } from '@/lib/api';
import { SERVER_ZONE, formatInZone } from '@/lib/datetime';
import PlayerPortrait from '@/components/player/PlayerPortrait';
import BackButton from '@/components/ui/BackButton';
import TeamBadge from '@/components/ui/TeamBadge';
import FollowButton from '@/components/follow/FollowButton';
import ShareButton from '@/components/ui/ShareButton';
import RecentForm from '@/components/player/RecentForm';
import PlayerCareer from '@/components/player/PlayerCareer';
import PlayerRanks from '@/components/player/PlayerRanks';
import { LiveProfile } from '@/components/player/LiveProfile';
import PlayerSeriesSection from '@/components/player/PlayerSeriesSection';
import { SeriesPerformanceSkeleton } from '@/components/player/SeriesPerformance';
import FormTabs from '@/components/player/FormTabs';
import { SectionHead } from '@/components/ui/Section';
import styles from './player.module.scss';
import { pageMeta } from '@/lib/seo';
import JsonLd from '@/components/seo/JsonLd';
import { breadcrumbs, person } from '@/lib/structuredData';

// No paths at build time: each is rendered on its first visit, then served from cache until it revalidates.
export function generateStaticParams() {
  return [];
}

const REVALIDATE = 3600;
// Live figures are kept current in the browser (useLiveCards), so the HTML's cards can be older.
const CARD_REVALIDATE = 300;

// The upstream refuses an unknown player key with a 400, so that is the 404; an outage throws to the error boundary.
// cache(): generateMetadata and the page share one read per request.
const loadPlayer = cache(async (id: string): Promise<PlayerProfile | null> =>
  getApiPlayerPage(id, { revalidate: REVALIDATE }).catch((err) => {
    if (isRejectedRequest(err)) return null;
    throw err;
  })
);

export async function generateMetadata(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const player = await loadPlayer(params.id).catch(() => null);
  if (!player) return { title: 'Player' };

  const bat = [...player.batting].sort((a, b) => b.runs - a.runs)[0];
  const bowl = [...player.bowling].sort((a, b) => b.wickets - a.wickets)[0];
  const line = bat?.runs
    ? `${bat.runs} runs at ${bat.average.toFixed(2)} in ${bat.format}`
    : bowl?.wickets
      ? `${bowl.wickets} wickets at ${bowl.average.toFixed(2)} in ${bowl.format}`
      : null;

  return pageMeta({
    title: `${player.name} — Profile, Stats & Recent Form`,
    path: `/players/${player.id}`,
    images: 'segment',
    description: [
      `${player.name}${player.countryShortName ? `, ${player.countryShortName}` : ''} — ${player.role.toLowerCase()}.`,
      line && `${line}.`,
      'Career stats, recent form and career debut information.',
    ]
      .filter(Boolean)
      .join(' '),
  });
}

// A birth date is a calendar date, so it is formatted in a fixed zone rather than shifted.
const fmtDate = (iso: string) => formatInZone(iso, 'date', SERVER_ZONE);

// ---------------------------------------------------------------- Page

export default async function PlayerPage(props: {
  params: Promise<{ id: string }>;
}) {
  const params = await props.params;
  const profile = await loadPlayer(params.id);
  if (!profile) notFound();
  const player = await withFreshForm(profile, { revalidate: CARD_REVALIDATE });

  const crest = teamLogoUrl(player.countryKey ?? undefined);

  // Third slot marks the upstream's lower-case traits for capitalising; other fields keep their own casing ("6 ft 1 in").
  const about = [
    ['Gender', player.gender],
    ['Role', player.role],
    player.bats && ['Bats', player.bats, true],
    player.bowls && ['Bowls', player.bowls, true],
    player.dateOfBirth && [
      'Born',
      `${fmtDate(player.dateOfBirth)}${player.age !== null ? ` (${player.age} yrs)` : ''}`,
    ],
    player.birthPlace && ['Birthplace', player.birthPlace],
    player.height && ['Height', player.height],
    player.nationality && ['Nationality', player.nationality],
    player.popularShot && ['Popular shot', player.popularShot, true],
  ].filter(Boolean) as Array<[string, string, boolean?]>;

  return (
    <LiveProfile key={player.id} served={player}>
      <div className={styles.page}>
        <JsonLd data={[person(player), breadcrumbs([{ name: 'Players', path: '/players' }, { name: player.name, path: `/players/${player.id}` }])]} />
        <BackButton className={styles.back} fallback="/players" />

        <header className={styles.hero}>
          <div className={styles.heroMain}>
            <PlayerPortrait name={player.name} src={player.image} />
            <div className={styles.identity}>
              <span className={styles.eyebrow}>{player.role}</span>
              <h1 className={styles.name}>{player.name}</h1>
              <p className={styles.meta}>
                {player.countryShortName && (
                  <span className={styles.country}>
                    <TeamBadge name={player.countryShortName} shortName={player.countryShortName} logo={crest} size="xs" />
                    {player.countryShortName}
                  </span>
                )}
                {player.age !== null && <span>{player.age} yrs</span>}
              </p>
            </div>
          </div>
          <div className={styles.actions}>
            <FollowButton kind="players" entity={{ id: player.id, name: player.name }} />
            <ShareButton title={player.name} />
          </div>
        </header>

        <PlayerRanks />

        <div className={styles.layout}>
          <div className={styles.main}>
            <FormTabs
              className={styles.section}
              recent={<RecentForm />}
              series={
                <Suspense fallback={<SeriesPerformanceSkeleton />}>
                  <PlayerSeriesSection
                    playerId={player.id}
                    role={player.role}
                    formatCodes={player.formatCodes}
                  />
                </Suspense>
              }
            />

            <PlayerCareer className={styles.section} />
          </div>

          <aside className={styles.side}>
            <section className={styles.section}>
              <SectionHead title="About" level={3} />
              <div className={styles.card}>
                <dl className={styles.about}>
                  {about.map(([label, value, capitalize]) => (
                    <div key={label} className={styles.aboutRow}>
                      <dt>{label}</dt>
                      <dd className={capitalize ? styles.capitalize : undefined}>{value}</dd>
                    </div>
                  ))}
                </dl>

                {player.teams.length > 0 && (
                  <div className={styles.cardBlock}>
                    <h4 className={styles.blockLabel}>Teams</h4>
                    <ul className={styles.teamList}>
                      {player.teams.map((team) => (
                        <li key={team}>{team}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {(player.instagram || player.twitter) && (
                  <ul className={`${styles.cardBlock} ${styles.social}`}>
                    {player.instagram && (
                      <li>
                        <a href={`https://instagram.com/${player.instagram}`} rel="noopener noreferrer nofollow" target="_blank">
                          Instagram
                        </a>
                      </li>
                    )}
                    {player.twitter && (
                      <li>
                        <a href={`https://x.com/${player.twitter}`} rel="noopener noreferrer nofollow" target="_blank">
                          X / Twitter
                        </a>
                      </li>
                    )}
                  </ul>
                )}
              </div>
            </section>

            {player.debuts.length > 0 && (
              <section className={styles.section}>
                <SectionHead title="Debuts" level={3} />
                <ol className={styles.debuts}>
                  {player.debuts.map((d) => (
                    <li key={d.format} className={styles.debutRow}>
                      <span className={styles.debutFormat}>{d.format}</span>
                      {d.matchId ? (
                        <Link href={`/matches/${d.matchId}`} className={styles.debutFixture}>
                          {d.fixture}
                        </Link>
                      ) : (
                        <span className={styles.debutFixture}>{d.fixture}</span>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </aside>
        </div>
      </div>
    </LiveProfile>
  );
}
