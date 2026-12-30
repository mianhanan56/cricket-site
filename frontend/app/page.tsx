import type { Match } from '@/types';
import { getApiMatchList, getApiMatchView } from '../lib/api';
import { seedOf } from '../lib/matchView';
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
  // Read at the page's own revalidate: a shorter one would rebuild the whole page that often.
  const view = await getApiMatchView(match.id, { revalidate, format: match.format }).catch(() => null);
  return view?.innings.length ? { id: match.id, view: { ...seedOf(view), story: null } } : null;
}

export default async function HomePage() {
  // The first match list comes with the page so crawlers see the matches and their links.
  const initialMatches = await getApiMatchList({ revalidate }).catch(() => []);
  const hero = await heroSeed(initialMatches);

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Live cricket scores, fixtures and results</h1>
      <HomeMatches initialMatches={initialMatches} initialHero={hero} />
    </div>
  );
}
