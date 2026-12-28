import { fields, type Shaper } from '../shape';

const batting = fields({
  fk: 'player',
  tm: 'team',
  mat: 'matches',
  inns: 'innings',
  runs: 'runs',
  hs: 'highScore',
  avg: 'average',
  sr: 'strikeRate',
  h: 'hundreds',
  ft: 'fifties',
  f: 'fours',
  s: 'sixes',
});

const bowling = fields({
  fk: 'player',
  tm: 'team',
  mat: 'matches',
  w: 'wickets',
  avg: 'average',
  sr: 'strikeRate',
  er: 'economy',
  f: 'fiveWickets',
});

const list = (value: unknown, shape: Shaper) => (Array.isArray(value) ? shape(value) : []);

/** `{data: {getFinalData: {Bt, Bl}}}` → `{batting, bowling}`. */
const top: Shaper = (value) => {
  const data = (value as { data?: { getFinalData?: { Bt?: unknown; Bl?: unknown } | null } } | null)?.data?.getFinalData;
  return { batting: list(data?.Bt, batting), bowling: list(data?.Bl, bowling) };
};

export const shapes: Record<string, Shaper> = {
  '/records/top': top,
  '/records/team': top,
};
