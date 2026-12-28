'use client';

import Link from 'next/link';
import type { PlayerProfile, PlayerRanking } from '@/types';
import { RANKINGS_FORMAT_KEYS, type RankingsFormat } from '@/lib/tabs';
import { useLiveProfile } from './LiveProfile';
import styles from './PlayerRanks.module.scss';

const RANK_CATEGORY = { Batter: 'batting', Bowler: 'bowling', 'All Rounder': 'all-rounder' } as const;

/** The rankings list a profile's position comes from, when it is one /rankings shows. */
function rankingHref(r: PlayerRanking, gender: PlayerProfile['gender']): string | null {
  const format = r.format.toLowerCase().replace(/^t20$/, 't20i') as RankingsFormat;
  if (!RANKINGS_FORMAT_KEYS.includes(format)) return null;
  return `/rankings?group=players&format=${format}&gender=${gender === 'Female' ? 'women' : 'men'}&category=${RANK_CATEGORY[r.discipline]}`;
}

export default function PlayerRanks() {
  const player = useLiveProfile();
  if (!player.rankings.length) return null;
  const bestRank = Math.min(...player.rankings.map((r) => r.position));

  return (
    <ul className={styles.ranks} aria-label="ICC rankings">
      {player.rankings.map((r) => {
        const href = rankingHref(r, player.gender);
        const body = (
          <>
            <span className={styles.rankLabel}>ICC {r.format}</span>
            <span className={styles.rankPos}>
              <span className={styles.rankHash}>#</span>
              {r.position}
            </span>
            <span className={styles.rankRole}>{r.discipline}</span>
          </>
        );
        return (
          <li key={`${r.format}-${r.discipline}`}>
            {href ? (
              <Link href={href} className={styles.rank} data-best={r.position === bestRank || undefined}>
                {body}
              </Link>
            ) : (
              <span className={styles.rank} data-best={r.position === bestRank || undefined}>
                {body}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
