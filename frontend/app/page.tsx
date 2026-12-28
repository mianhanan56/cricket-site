import type { Match } from '@/types';
import { getApiMatchFeed, getApiMatchListSeeded, getApiScorecardSeeded } from '../lib/api';
import { rankLive } from '../lib/featured';
import { isLiveNow } from '../lib/matchState';
import { HOME_DESCRIPTION, HOME_TITLE, pageMeta } from '../lib/seo';
import HomeMatches from '../components/home/HomeMatches';
import type { HeroSeed } from '../components/home/LiveHero';
import styles from './page.module.scss';

export const metadata = pageMeta({ title: HOME_TITLE, absoluteTitle: true, description: HOME_DESCRIPTION, path: '/' });

// Static and revalidated: the client poll takes over the list on mount, so the HTML only
// needs to be fresh enough for crawlers. Tab and type filters are read from the URL in the browser.
export const revalidate = 60;

/** The match the stage opens on for a reader who follows no one, as `HomeMatches` picks it. */
async function heroSeed(matches: Match[]): Promise<HeroSeed | null> {
  const match = rankLive(matches.filter(isLiveNow))[0];
  if (!match) return null;
  // Every read at the page's own revalidate: a shorter one would rebuild the whole page that often.
  const [card, feed] = await Promise.all([
    getApiScorecardSeeded(match.id, { revalidate, ballsPerOver: match.ballsPerOver, status: match.status }).catch(() => null),
    getApiMatchFeed(match.id, { revalidate, wholeOver: true }).catch(() => null),
  ]);
  if (!card?.innings.length && !feed?.balls.length) return null;
  return { id: match.id, innings: card?.innings ?? [], balls: feed?.balls ?? [], names: card?.names ?? {} };
}

export default async function HomePage() {
  // The first match list comes with the page so crawlers see the matches and their links.
  const { matches: initialMatches, names } = await getApiMatchListSeeded({ revalidate }).catch(() => ({
    matches: [],
    names: {},
  }));
  const hero = await heroSeed(initialMatches);

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Live cricket scores, fixtures and results</h1>
      <HomeMatches initialMatches={initialMatches} initialNames={names} initialHero={hero} />
    </div>
  );
}
