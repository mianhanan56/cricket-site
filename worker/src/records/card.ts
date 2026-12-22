// One scorecard (php /getSC4) as each player's figures for the match. The packed layouts are the
// ones frontend/lib/api/scorecard.ts decodes:
//   b  batting  key.runs.balls.4s.6s.teamBalls.teamRuns.dismissal.bowler.fielder/…  (a bare key did not bat)
//   a  bowling  key.runs.balls.maidens.wickets
//   c  the batting side, d  "runs/wickets(balls" — absent until the innings starts

/** One player's match. Batting counts are zero when they did not bat, bowling when they did not bowl. */
export interface PlayerMatch {
  player: string;
  team: string;
  /** Batting innings, not outs, runs, balls faced, runs scored in innings with balls recorded. */
  inns: number;
  notOuts: number;
  runs: number;
  balls: number;
  ballsRuns: number;
  fours: number;
  sixes: number;
  /** Best innings of the match; `highNotOut` when it was unbeaten. */
  high: number;
  highNotOut: boolean;
  hundreds: number;
  fifties: number;
  bowlInns: number;
  bowlBalls: number;
  bowlRuns: number;
  wickets: number;
  maidens: number;
  fiveWickets: number;
  /** Best innings figures of the match, wickets then runs. */
  bestWickets: number;
  bestRuns: number;
}

interface RawInnings {
  a?: unknown;
  b?: unknown;
  c?: unknown;
  d?: unknown;
}

const DISMISSAL = 7;
// Retired hurt ends an innings unbeaten; absent hurt is no innings at all (Cricinfo's rules).
const RETIRED_HURT = '11';
const ABSENT_HURT = '13';

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const n = (v: string | undefined): number => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0;
};
const head = (line: string): string[] => line.split('/')[0].split('.');

function blank(player: string, team: string): PlayerMatch {
  return {
    player,
    team,
    inns: 0,
    notOuts: 0,
    runs: 0,
    balls: 0,
    ballsRuns: 0,
    fours: 0,
    sixes: 0,
    high: 0,
    highNotOut: false,
    hundreds: 0,
    fifties: 0,
    bowlInns: 0,
    bowlBalls: 0,
    bowlRuns: 0,
    wickets: 0,
    maidens: 0,
    fiveWickets: 0,
    bestWickets: 0,
    bestRuns: 0,
  };
}

const inningsOf = (body: unknown): RawInnings[] =>
  (Array.isArray(body) ? body : body && typeof body === 'object' ? Object.values(body) : []).filter(
    (i): i is RawInnings => typeof i === 'object' && i !== null && !Array.isArray(i)
  );

/** Whether a body is a scorecard at all (sides named), as opposed to an error or an empty answer. */
export const isCard = (body: unknown): boolean => inningsOf(body).some((i) => typeof i.c === 'string' && Array.isArray(i.b));

/**
 * Every player's figures for one match, or null when no innings started (abandoned without a
 * ball, or a card the upstream hasn't filled). `teams` are the match's two sides, which name
 * the bowling side of each innings. In a one-day or T20 match a third innings on is a super
 * over, which no record counts.
 */
export function readCard(body: unknown, teams: [string, string], limitedOvers = false): PlayerMatch[] | null {
  const innings = inningsOf(body).slice(0, limitedOvers ? 2 : undefined);
  if (!innings.some((i) => typeof i.d === 'string' && /^\d+\/\d+/.test(i.d))) return null;

  const players = new Map<string, PlayerMatch>();
  const get = (key: string, team: string) => {
    let p = players.get(key);
    if (!p) players.set(key, (p = blank(key, team)));
    return p;
  };

  for (const inn of innings) {
    const batting = typeof inn.c === 'string' ? inn.c : '';
    const bowling = batting === teams[0] ? teams[1] : batting === teams[1] ? teams[0] : '';

    for (const line of strings(inn.b)) {
      const f = head(line);
      const key = f[0];
      if (!key) continue;
      const p = get(key, batting);
      if (batting) p.team = batting;
      if (f.length < 2 || f[DISMISSAL] === ABSENT_HURT) continue;

      const runs = n(f[1]);
      const balls = n(f[2]);
      const notOut = f.length <= DISMISSAL || f[DISMISSAL] === RETIRED_HURT;
      p.inns += 1;
      if (notOut) p.notOuts += 1;
      p.runs += runs;
      // Old cards carry 0 balls for a scoring innings: unknown, so kept out of the strike rate.
      if (balls > 0) {
        p.balls += balls;
        p.ballsRuns += runs;
      }
      p.fours += n(f[3]);
      p.sixes += n(f[4]);
      if (runs >= 100) p.hundreds += 1;
      else if (runs >= 50) p.fifties += 1;
      if (runs > p.high || (runs === p.high && notOut)) {
        p.high = runs;
        p.highNotOut = notOut;
      }
    }

    for (const line of strings(inn.a)) {
      const [key, runs, balls, maidens, wickets] = head(line);
      if (!key || balls === undefined) continue;
      const p = get(key, bowling);
      const w = n(wickets);
      const r = n(runs);
      p.bowlInns += 1;
      p.bowlBalls += n(balls);
      p.bowlRuns += r;
      p.maidens += n(maidens);
      p.wickets += w;
      if (w >= 5) p.fiveWickets += 1;
      if (p.bowlInns === 1 || w > p.bestWickets || (w === p.bestWickets && r < p.bestRuns)) {
        p.bestWickets = w;
        p.bestRuns = r;
      }
    }
  }

  return [...players.values()];
}
