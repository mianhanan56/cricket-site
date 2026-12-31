// Series rankings aggregated from every played match's scorecard: the upstream's own
// leaderboard is a GraphQL call keyed by ids nothing public resolves.
import type { InningsScore, SeriesBattingTotals, SeriesBowlingTotals, SeriesStatKind, SeriesStatRow, SeriesStatTable, Team } from '@/types';
import { behind } from '../liveScore';
import { DEFAULT_BALLS_PER_OVER, HUNDRED_BALLS_PER_OVER, ballsFrom, oversFrom } from '../overs';
import { inWidth, type FetchOpts } from './client';
import { cleanKey, nameSeed, playerImageUrl, type NameSeed } from './names';
import { getApiScorecard } from './scorecard';
import { FORMAT_DAYS, getApiSeriesSchedule, type SeriesScheduleMatch } from './series';

/** Matches whose cards are read for one table. Two full seasons of a league. */
const STAT_MATCH_CAP = 80;

const STAT_FETCH_WIDTH = 8;

/** For a card that can still be corrected. A live card is read at the scorecard's own pace. */
const STAT_REVALIDATE = 900;
/** For a final card: a page reads up to STAT_MATCH_CAP, and anyone can open every series' page. */
const SETTLED_REVALIDATE = 86_400;

const perOverOf = (match: SeriesScheduleMatch): number =>
  match.format === 'HUNDRED' ? HUNDRED_BALLS_PER_OVER : DEFAULT_BALLS_PER_OVER;

/** One player's figures over any number of matches. */
export interface PlayerTotals {
  playerKey: string;
  name: string;
  team: Team;
  /** Matches the player appeared in, either discipline. */
  matches: number;
  bat: {
    innings: number;
    runs: number;
    balls: number;
    fours: number;
    sixes: number;
    notOuts: number;
    fifties: number;
    hundreds: number;
    best: number;
    bestNotOut: boolean;
  };
  bowl: {
    innings: number;
    balls: number;
    runs: number;
    wickets: number;
    bestWickets: number;
    bestRuns: number;
    fiveFors: number;
    /** The series' over: five-ball sets in The Hundred. */
    perOver: number;
  };
}

export interface StatTotals {
  matchesCounted: number;
  players: PlayerTotals[];
}

function emptyTotals(playerKey: string, name: string, team: Team): PlayerTotals {
  return {
    playerKey,
    name,
    team,
    matches: 1,
    bat: {
      innings: 0,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      notOuts: 0,
      fifties: 0,
      hundreds: 0,
      best: -1,
      bestNotOut: false,
    },
    bowl: { innings: 0, balls: 0, runs: 0, wickets: 0, bestWickets: -1, bestRuns: 0, fiveFors: 0, perOver: DEFAULT_BALLS_PER_OVER },
  };
}

const ratio = (top: number, bottom: number): number | null =>
  bottom > 0 ? Math.round((top / bottom) * 100) / 100 : null;

/** How each table is labelled, sorted, and what figure it prints. */
const STAT_SPECS: Record<
  SeriesStatKind,
  {
    label: string;
    discipline: 'BATTING' | 'BOWLING';
    /** Rows that do not clear this are not in the table at all. */
    qualifies: (row: SeriesStatRow) => boolean;
    /** The printed figure. */
    value: (row: SeriesStatRow) => string;
    /** Descending sort keys, most significant first. Ties fall to the next. */
    keys: (row: SeriesStatRow) => number[];
    qualifier: string | null;
  }
> = {
  RUNS: {
    label: 'Most runs',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.innings > 0,
    value: (r) => String(r.batting.runs),
    keys: (r) => [r.batting.runs, r.batting.strikeRate ?? 0],
    qualifier: null,
  },
  WICKETS: {
    label: 'Most wickets',
    discipline: 'BOWLING',
    qualifies: (r) => r.bowling.innings > 0,
    value: (r) => String(r.bowling.wickets),
    keys: (r) => [r.bowling.wickets, -(r.bowling.economy ?? 99)],
    qualifier: null,
  },
  HIGHEST_SCORE: {
    label: 'Highest score',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.innings > 0,
    value: (r) => r.batting.highest,
    // The `*` is stripped for sorting; an unbeaten score of the same size ranks
    // above a dismissed one, which is how a scorecard reads it.
    keys: (r) => [Number.parseInt(r.batting.highest, 10) || 0, r.batting.highest.includes('*') ? 1 : 0],
    qualifier: null,
  },
  BEST_FIGURES: {
    label: 'Best figures',
    discipline: 'BOWLING',
    qualifies: (r) => r.bowling.wickets > 0,
    value: (r) => r.bowling.best,
    keys: (r) => {
      const [w, runs] = r.bowling.best.split('/');
      return [Number.parseInt(w, 10) || 0, -(Number.parseInt(runs, 10) || 0)];
    },
    qualifier: null,
  },
  SIXES: {
    label: 'Most sixes',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.sixes > 0,
    value: (r) => String(r.batting.sixes),
    keys: (r) => [r.batting.sixes, r.batting.runs],
    qualifier: null,
  },
  FOURS: {
    label: 'Most fours',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.fours > 0,
    value: (r) => String(r.batting.fours),
    keys: (r) => [r.batting.fours, r.batting.runs],
    qualifier: null,
  },
  FIFTIES: {
    label: 'Most fifties',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.fifties > 0,
    value: (r) => String(r.batting.fifties),
    keys: (r) => [r.batting.fifties, r.batting.runs],
    qualifier: null,
  },
  HUNDREDS: {
    label: 'Most hundreds',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.hundreds > 0,
    value: (r) => String(r.batting.hundreds),
    keys: (r) => [r.batting.hundreds, r.batting.runs],
    qualifier: null,
  },
  // The two rate tables need a cut, or they are won by a tail-ender who hit one
  // ball for six and a bowler who was taken off after an over.
  STRIKE_RATE: {
    label: 'Best strike rate',
    discipline: 'BATTING',
    qualifies: (r) => r.batting.balls >= 30 && r.batting.strikeRate !== null,
    value: (r) => (r.batting.strikeRate ?? 0).toFixed(2),
    keys: (r) => [r.batting.strikeRate ?? 0, r.batting.runs],
    qualifier: '30 balls faced',
  },
  ECONOMY: {
    label: 'Best economy',
    discipline: 'BOWLING',
    qualifies: (r) => r.bowling.overs >= 10 && r.bowling.economy !== null,
    value: (r) => (r.bowling.economy ?? 0).toFixed(2),
    // Ascending, so the key is negated — the whole sort is one direction.
    keys: (r) => [-(r.bowling.economy ?? 99), r.bowling.wickets],
    qualifier: '10 overs bowled',
  },
};

export function seriesStatLabel(kind: SeriesStatKind): string {
  return STAT_SPECS[kind].label;
}

export const SERIES_STAT_KINDS = Object.keys(STAT_SPECS) as SeriesStatKind[];

/**
 * The matches a series' figures count. A tour's warm-ups sit in the same schedule, but their
 * runs are not series runs and the upstream's own leaders leave them out.
 */
export function countedMatches(matches: SeriesScheduleMatch[]): SeriesScheduleMatch[] {
  const proper = matches.filter((m) => m.matchNo !== 'Tour');
  return proper.length ? proper : matches;
}

/** What one match's card adds to each player's series. */
export function cardTotals(match: SeriesScheduleMatch, innings: InningsScore[]): StatTotals {
  const players = new Map<string, PlayerTotals>();
  const perOver = perOverOf(match);
  const entry = (playerId: string, name: string, team: Team): PlayerTotals => {
    const key = cleanKey(playerId);
    const held = players.get(key) ?? emptyTotals(key, name, team);
    players.set(key, held);
    return held;
  };

  for (const inn of innings) {
    const awayBatted = Boolean(inn.teamId) && match.awayTeam.id === cleanKey(inn.teamId);
    const [batted, bowled] = awayBatted ? [match.awayTeam, match.homeTeam] : [match.homeTeam, match.awayTeam];

    for (const line of inn.batting ?? []) {
      if (!line.playerId) continue;
      const { bat } = entry(line.playerId, line.name, batted);
      bat.innings += 1;
      bat.runs += line.runs;
      bat.balls += line.balls;
      bat.fours += line.fours;
      bat.sixes += line.sixes;
      // Retired hurt is not an innings ended by the bowler, but it is not a
      // not-out for averaging either: the upstream counts it as one, so this does too.
      if (!line.out) bat.notOuts += 1;
      if (line.runs >= 100) bat.hundreds += 1;
      else if (line.runs >= 50) bat.fifties += 1;
      keepBestBat(bat, line.runs, !line.out);
    }

    for (const line of inn.bowling ?? []) {
      if (!line.playerId) continue;
      const { bowl } = entry(line.playerId, line.name, bowled);
      bowl.innings += 1;
      bowl.perOver = perOver;
      bowl.balls += ballsFrom(line.overs, perOver);
      bowl.runs += line.runs;
      bowl.wickets += line.wickets;
      if (line.wickets >= 5) bowl.fiveFors += 1;
      keepBestBowl(bowl, line.wickets, line.runs);
    }
  }

  return { matchesCounted: innings.length ? 1 : 0, players: [...players.values()] };
}

function keepBestBat(bat: PlayerTotals['bat'], runs: number, notOut: boolean) {
  if (runs > bat.best) {
    bat.best = runs;
    bat.bestNotOut = notOut;
  } else if (runs === bat.best && notOut) {
    bat.bestNotOut = true;
  }
}

function keepBestBowl(bowl: PlayerTotals['bowl'], wickets: number, runs: number) {
  if (wickets > bowl.bestWickets || (wickets === bowl.bestWickets && runs < bowl.bestRuns)) {
    bowl.bestWickets = wickets;
    bowl.bestRuns = runs;
  }
}

/** Totals over separate sets of matches, added together. The parts are left as they were. */
export function sumTotals(parts: StatTotals[]): StatTotals {
  const players = new Map<string, PlayerTotals>();

  for (const p of parts.flatMap((part) => part.players)) {
    const held = players.get(p.playerKey);
    if (!held) {
      players.set(p.playerKey, { ...p, bat: { ...p.bat }, bowl: { ...p.bowl } });
      continue;
    }
    held.matches += p.matches;
    for (const k of ['innings', 'runs', 'balls', 'fours', 'sixes', 'notOuts', 'fifties', 'hundreds'] as const) {
      held.bat[k] += p.bat[k];
    }
    keepBestBat(held.bat, p.bat.best, p.bat.bestNotOut);
    for (const k of ['innings', 'balls', 'runs', 'wickets', 'fiveFors'] as const) held.bowl[k] += p.bowl[k];
    if (p.bowl.innings) held.bowl.perOver = p.bowl.perOver;
    keepBestBowl(held.bowl, p.bowl.bestWickets, p.bowl.bestRuns);
  }

  return { matchesCounted: parts.reduce((n, part) => n + part.matchesCounted, 0), players: [...players.values()] };
}

/** Whether one match's totals come from an older copy of its card than `held` does. */
export function totalsBehind(next: StatTotals, held: StatTotals): boolean {
  const progress = ({ players }: StatTotals) => {
    const sum = (figure: (p: PlayerTotals) => number) => players.reduce((n, p) => n + figure(p), 0);
    return [sum((p) => p.bowl.balls), sum((p) => p.bat.runs), sum((p) => p.bowl.wickets)];
  };
  return behind(progress(next), progress(held));
}

/** A series' figures at render, split so the browser re-reads only the cards that can still change. */
export interface SeriesStatSource {
  /** Matches not to read again: their cards are final and summed, or they fall outside the cap. */
  settledIds: string[];
  settled: StatTotals;
  /** Every other match, with what its card said at render: null before the first ball or on a failed read. */
  open: Array<{ match: SeriesScheduleMatch; totals: StatTotals | null }>;
  /** The names behind the schedule, which the browser reads again on opening. */
  names: NameSeed;
}

/** Finished, with its scheduled days and one more behind it, so the cached card is the final one. */
const isSettled = (m: SeriesScheduleMatch, now: number): boolean =>
  m.status === 'COMPLETED' && now - +new Date(m.startTime) > (FORMAT_DAYS[m.format] + 1) * 86_400_000;

export async function getApiSeriesStatSource(
  matches: SeriesScheduleMatch[],
  opts: FetchOpts & { seriesId?: string } = {}
): Promise<SeriesStatSource> {
  const counted = countedMatches(matches).filter((m) => m.matchKey);
  // A live match counts: its innings so far are real runs, and the upstream's own tables include them.
  const started = counted.filter((m) => m.status !== 'UPCOMING');
  const played = started.slice(-STAT_MATCH_CAP);

  const now = Date.now();
  const cards = await inWidth(played, STAT_FETCH_WIDTH, async (match) => {
    const read = (revalidate: number, final = false) =>
      getApiScorecard(match.matchKey as string, { revalidate, final, ballsPerOver: perOverOf(match), signal: opts.signal });
    const card = await (match.status === 'LIVE'
      ? read(15)
      : isSettled(match, now)
        ? // Empty is an abandoned match, or the upstream's lapse: not one to hold for a day.
          read(SETTLED_REVALIDATE, true).then((innings) => (innings.length ? innings : read(STAT_REVALIDATE)))
        : read(STAT_REVALIDATE)
    ).catch(() => null);
    return { match, totals: card && cardTotals(match, card) };
  });

  const settled: StatTotals[] = [];
  const settledIds = started.slice(0, -STAT_MATCH_CAP).map((m) => m.matchKey as string);
  const open: SeriesStatSource['open'] = [];
  const names = nameSeed({
    t: matches.flatMap((m) => [m.homeTeam.id, m.awayTeam.id]),
    v: matches.map((m) => m.venueId ?? ''),
    s: opts.seriesId ? [opts.seriesId] : [],
  });
  for (const { match, totals } of cards) {
    if (totals && isSettled(match, now)) {
      settled.push(totals);
      settledIds.push(match.matchKey as string);
    } else {
      open.push({ match, totals });
    }
  }
  for (const match of counted) if (match.status === 'UPCOMING') open.push({ match, totals: null });

  return { settledIds, settled: sumTotals(settled), open, names };
}

function rowOf(acc: PlayerTotals): SeriesStatRow {
  const batting: SeriesBattingTotals = {
    matches: acc.matches,
    innings: acc.bat.innings,
    runs: acc.bat.runs,
    balls: acc.bat.balls,
    highest: acc.bat.best < 0 ? '—' : `${acc.bat.best}${acc.bat.bestNotOut ? '*' : ''}`,
    notOuts: acc.bat.notOuts,
    average: ratio(acc.bat.runs, acc.bat.innings - acc.bat.notOuts),
    strikeRate: acc.bat.balls > 0 ? Math.round((acc.bat.runs / acc.bat.balls) * 10000) / 100 : null,
    fours: acc.bat.fours,
    sixes: acc.bat.sixes,
    fifties: acc.bat.fifties,
    hundreds: acc.bat.hundreds,
  };

  const bowling: SeriesBowlingTotals = {
    matches: acc.matches,
    innings: acc.bowl.innings,
    overs: oversFrom(acc.bowl.balls, acc.bowl.perOver),
    runs: acc.bowl.runs,
    wickets: acc.bowl.wickets,
    best: acc.bowl.bestWickets < 0 ? '—' : `${acc.bowl.bestWickets}/${acc.bowl.bestRuns}`,
    average: ratio(acc.bowl.runs, acc.bowl.wickets),
    economy:
      acc.bowl.balls > 0
        ? Math.round((acc.bowl.runs / (acc.bowl.balls / acc.bowl.perOver)) * 100) / 100
        : null,
    strikeRate: ratio(acc.bowl.balls, acc.bowl.wickets),
    fiveFors: acc.bowl.fiveFors,
  };

  return {
    rank: 0,
    playerKey: acc.playerKey,
    playerName: acc.name,
    playerImage: acc.playerKey ? playerImageUrl(acc.playerKey) : null,
    team: acc.team,
    value: '',
    batting,
    bowling,
  };
}

/** One ranking, the top `limit` players; null while nobody qualifies. */
export function rankTotals(kind: SeriesStatKind, totals: StatTotals, limit = 10): SeriesStatTable | null {
  const spec = STAT_SPECS[kind];
  const ranked = totals.players
    .map(rowOf)
    .filter(spec.qualifies)
    .sort((a, b) => {
      const ka = spec.keys(a);
      const kb = spec.keys(b);
      for (let i = 0; i < ka.length; i++) {
        if (kb[i] !== ka[i]) return kb[i] - ka[i];
      }
      return a.playerName.localeCompare(b.playerName);
    })
    .slice(0, limit)
    .map((row, i) => ({ ...row, rank: i + 1, value: spec.value(row) }));

  if (!ranked.length) return null;

  return {
    kind,
    label: spec.label,
    discipline: spec.discipline,
    rows: ranked,
    matchesCounted: totals.matchesCounted,
    qualifier: spec.qualifier,
  };
}

export const sourceTotals = (source: SeriesStatSource): StatTotals =>
  sumTotals([source.settled, ...source.open.flatMap((o) => o.totals ?? [])]);

/** Several rankings off one read of the cards; each null where the series has no card to read yet. */
export async function getApiSeriesStatTables(
  seriesKey: string,
  kinds: SeriesStatKind[],
  opts: FetchOpts & { limit?: number } = {}
): Promise<Partial<Record<SeriesStatKind, SeriesStatTable | null>>> {
  const schedule = await getApiSeriesSchedule(seriesKey, { revalidate: STAT_REVALIDATE, ...opts }).catch(() => null);
  const totals = schedule ? sourceTotals(await getApiSeriesStatSource(schedule.matches, opts)) : null;
  return Object.fromEntries(kinds.map((kind) => [kind, totals ? rankTotals(kind, totals, opts.limit) : null]));
}
