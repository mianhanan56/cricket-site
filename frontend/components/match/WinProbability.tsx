'use client';

import type { InningsScore, Match } from '@/types';
import type { RevisedTarget } from '@/lib/telemetry';
import { winProbability } from '@/lib/winProbability';
import styles from './WinProbability.module.scss';

export default function WinProbability({
  match,
  innings,
  revised = null,
}: {
  match: Match;
  /** The fetched card — only it is in innings order, which a chase is read off. */
  innings: InningsScore[];
  revised?: RevisedTarget | null;
}) {
  const wp = winProbability(match, innings, revised);
  if (!wp) return null;

  return (
    <section className={styles.widget} aria-label="Win probability">
      <div className={styles.head}>
        <h2 className={styles.title}>Win probability</h2>
      </div>
      <div className={styles.labels}>
        <span className={styles.homeLabel}>
          {match.homeTeam.shortName} <strong>{wp.homePct}%</strong>
        </span>
        {wp.drawPct > 0 && (
          <span className={styles.drawLabel}>
            Draw <strong>{wp.drawPct}%</strong>
          </span>
        )}
        <span className={styles.awayLabel}>
          <strong>{wp.awayPct}%</strong> {match.awayTeam.shortName}
        </span>
      </div>
      <svg
        className={styles.bar}
        viewBox="0 0 100 6"
        preserveAspectRatio="none"
        role="img"
        aria-label={
          `Win probability ${match.homeTeam.shortName} ${wp.homePct}%` +
          (wp.drawPct ? `, draw ${wp.drawPct}%` : '') +
          `, ${match.awayTeam.shortName} ${wp.awayPct}%`
        }
      >
        <rect className={styles.home} x="0" y="0" width={wp.homePct} height="6" />
        {wp.drawPct > 0 && <rect className={styles.draw} x={wp.homePct} y="0" width={wp.drawPct} height="6" />}
        <rect className={styles.away} x={wp.homePct + wp.drawPct} y="0" width={wp.awayPct} height="6" />
        <line className={styles.mid} x1="50" x2="50" y1="0" y2="6" />
      </svg>
    </section>
  );
}
