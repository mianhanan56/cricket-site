'use client';

import Link from 'next/link';
import type { PlayerBattingCareer, PlayerBowlingCareer } from '@/types';
import InfoTip from '../ui/InfoTip';
import { SectionHead } from '../ui/Section';
import TableScroll from '../ui/TableScroll';
import CareerTabs, { type CareerLevel } from './CareerTabs';
import { useLiveProfile } from './LiveProfile';
import styles from './PlayerCareer.module.scss';

const fmtRate = (value: number) => (value > 0 ? value.toFixed(2) : '—');
const fmtCount = (value: number | null) => (value === null ? '—' : String(value));

const total = <T,>(rows: T[], pick: (row: T) => number) => rows.reduce((sum, row) => sum + pick(row), 0);
const ratio = (top: number, bottom: number, scale = 1) => (bottom > 0 ? (top / bottom) * scale : 0);

// The upstream sends no balls, dismissals or runs conceded, so they are recovered from each format's rates.
function battingTotals(rows: PlayerBattingCareer[]) {
  const runs = total(rows, (r) => r.runs);
  const outs = total(rows, (r) => (r.average > 0 ? Math.round(r.runs / r.average) : 0));
  const balls = rows.every((r) => !r.runs || r.strikeRate > 0)
    ? total(rows, (r) => (r.strikeRate > 0 ? Math.round((r.runs * 100) / r.strikeRate) : 0))
    : 0;
  return { average: ratio(runs, outs), strikeRate: ratio(runs, balls, 100) };
}

function bowlingTotals(rows: PlayerBowlingCareer[]) {
  const taking = rows.filter((r) => r.wickets > 0 && r.average > 0 && r.strikeRate > 0);
  const wickets = total(taking, (r) => r.wickets);
  const runs = total(taking, (r) => Math.round(r.average * r.wickets));
  const balls = total(taking, (r) => Math.round(r.strikeRate * r.wickets));
  return { average: ratio(runs, wickets), economy: ratio(runs, balls, 6), strikeRate: ratio(balls, wickets) };
}

function bestFigures(rows: PlayerBowlingCareer[]) {
  const parsed = rows.flatMap((r) => {
    const [wickets, runs] = (r.best ?? '').split(/[/-]/).map(Number);
    return Number.isFinite(wickets) && Number.isFinite(runs) ? [{ wickets, runs, label: r.best }] : [];
  });
  parsed.sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  return parsed[0]?.label ?? '—';
}

type CareerRow = { format: string; partOf: string | null };

/** Each slice row (WC ODI) moved directly under the row it belongs to. */
function nestSlices<T extends CareerRow>(rows: T[]): T[] {
  const slices = rows.filter((r) => r.partOf);
  const nested = rows
    .filter((r) => !r.partOf)
    .flatMap((r) => [r, ...slices.filter((s) => s.partOf === r.format)]);
  return [...nested, ...slices.filter((s) => !nested.includes(s))];
}

function FormatCell({ row }: { row: CareerRow }) {
  if (!row.partOf) return <th scope="row">{row.format}</th>;
  return (
    <th scope="row" className={styles.slice}>
      <span className={styles.sliceLabel}>
        {row.format}
        <InfoTip label={`About ${row.format}`} text={`Counted in ${row.partOf}, not in Career`} />
      </span>
    </th>
  );
}

function HighScore({ row }: { row: PlayerBattingCareer }) {
  if (!row.highScore) return <>—</>;
  if (!row.highScoreMatchId) return <>{row.highScore}</>;
  return (
    <Link href={`/matches/${row.highScoreMatchId}`} className={styles.cellLink}>
      {row.highScore}
    </Link>
  );
}

function BattingCareer({ rows, level }: { rows: PlayerBattingCareer[]; level: string }) {
  const counted = rows.filter((r) => !r.partOf);
  const career = battingTotals(counted);
  return (
    <TableScroll className={styles.tableWrap} label={`${level} batting career by format`}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Format</th>
            <th scope="col">Mat</th>
            <th scope="col">Inn</th>
            <th scope="col">Runs</th>
            <th scope="col">HS</th>
            <th scope="col">Avg</th>
            <th scope="col">SR</th>
            <th scope="col">100s</th>
            <th scope="col">50s</th>
            <th scope="col">4s</th>
            <th scope="col">6s</th>
            <th scope="col">Ducks</th>
          </tr>
        </thead>
        <tbody>
          {nestSlices(rows).map((r, i) => (
            <tr key={`${r.format}-${i}`}>
              <FormatCell row={r} />
              <td>{r.matches}</td>
              <td>{r.innings}</td>
              <td className={styles.figure}>{r.runs}</td>
              <td>
                <HighScore row={r} />
              </td>
              <td>{fmtRate(r.average)}</td>
              <td>{fmtRate(r.strikeRate)}</td>
              <td>{r.hundreds}</td>
              <td>{r.fifties}</td>
              <td>{r.fours}</td>
              <td>{r.sixes}</td>
              <td>{fmtCount(r.ducks)}</td>
            </tr>
          ))}
        </tbody>
        {counted.length > 1 && (
          <tfoot>
            <tr>
              <th scope="row">Career</th>
              <td>{total(counted, (r) => r.matches)}</td>
              <td>{total(counted, (r) => r.innings)}</td>
              <td className={styles.figure}>{total(counted, (r) => r.runs)}</td>
              <td>{Math.max(...rows.map((r) => r.highScore)) || '—'}</td>
              <td>{fmtRate(career.average)}</td>
              <td>{fmtRate(career.strikeRate)}</td>
              <td>{total(counted, (r) => r.hundreds)}</td>
              <td>{total(counted, (r) => r.fifties)}</td>
              <td>{total(counted, (r) => r.fours)}</td>
              <td>{total(counted, (r) => r.sixes)}</td>
              <td>—</td>
            </tr>
          </tfoot>
        )}
      </table>
    </TableScroll>
  );
}

function BowlingCareer({ rows, level }: { rows: PlayerBowlingCareer[]; level: string }) {
  const counted = rows.filter((r) => !r.partOf);
  const career = bowlingTotals(counted);
  return (
    <TableScroll className={styles.tableWrap} label={`${level} bowling career by format`}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Format</th>
            <th scope="col">Mat</th>
            <th scope="col">Inn</th>
            <th scope="col">Wkts</th>
            <th scope="col">Best</th>
            <th scope="col">Avg</th>
            <th scope="col">Econ</th>
            <th scope="col">SR</th>
            <th scope="col">3W</th>
            <th scope="col">5W</th>
          </tr>
        </thead>
        <tbody>
          {nestSlices(rows).map((r, i) => (
            <tr key={`${r.format}-${i}`}>
              <FormatCell row={r} />
              <td>{r.matches}</td>
              <td>{r.innings}</td>
              <td className={styles.figure}>{r.wickets}</td>
              <td>{r.best ?? '—'}</td>
              <td>{fmtRate(r.average)}</td>
              <td>{fmtRate(r.economy)}</td>
              <td>{fmtRate(r.strikeRate)}</td>
              <td>{r.threeWickets}</td>
              <td>{r.fiveWickets}</td>
            </tr>
          ))}
        </tbody>
        {counted.length > 1 && (
          <tfoot>
            <tr>
              <th scope="row">Career</th>
              <td>{total(counted, (r) => r.matches)}</td>
              <td>{total(counted, (r) => r.innings)}</td>
              <td className={styles.figure}>{total(counted, (r) => r.wickets)}</td>
              <td>{bestFigures(counted)}</td>
              <td>{fmtRate(career.average)}</td>
              <td>{fmtRate(career.economy)}</td>
              <td>{fmtRate(career.strikeRate)}</td>
              <td>{total(counted, (r) => r.threeWickets)}</td>
              <td>{total(counted, (r) => r.fiveWickets)}</td>
            </tr>
          </tfoot>
        )}
      </table>
    </TableScroll>
  );
}

const CAREER_LEVELS: Array<{ value: CareerLevel; label: string; international: boolean }> = [
  { value: 'international', label: 'International', international: true },
  { value: 'domestic', label: 'Domestic', international: false },
];

/** Both tables for one level; a level with neither is left out. */
function careerLevels(batting: PlayerBattingCareer[], bowling: PlayerBowlingCareer[]) {
  return CAREER_LEVELS.flatMap(({ value, label, international }) => {
    const bat = batting.filter((r) => r.international === international);
    const bowl = bowling.filter((r) => r.international === international);
    if (!bat.length && !bowl.length) return [];
    const content = (
      <div className={styles.career}>
        {bat.length > 0 && (
          <div>
            <SectionHead title="Batting" level={3} />
            <BattingCareer rows={bat} level={label} />
          </div>
        )}
        {bowl.length > 0 && (
          <div>
            <SectionHead title="Bowling" level={3} />
            <BowlingCareer rows={bowl} level={label} />
          </div>
        )}
      </div>
    );
    return [{ value, label, content }];
  });
}

export default function PlayerCareer({ className }: { className?: string }) {
  const player = useLiveProfile();
  // The upstream returns a row for every competition a player was ever listed under, played or not.
  const levels = careerLevels(
    player.batting.filter((r) => r.matches > 0),
    player.bowling.filter((r) => r.innings > 0 || r.wickets > 0)
  );
  return levels.length > 0 ? <CareerTabs className={className} levels={levels} /> : null;
}
