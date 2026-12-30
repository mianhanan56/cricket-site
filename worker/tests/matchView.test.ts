import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ViewDesk, briefOf, formatOf, storyInnings, storyOf, walk, type ViewReads } from '../src/match/view';
import type { ApiFeedRow, InningsScore, Match } from '../src/shared';

const NAMES = {
  t: [{ f_key: 'A', n: 'Alpha', sn: 'ALP' }, { f_key: 'B', n: 'Beta', sn: 'BET' }],
  p: ['P1', 'P2', 'P3', 'Q1', 'Q2'].map((k) => ({ f_key: k, n: `Player ${k}` })),
};

const side = (id: string, shortName: string) => ({ id, name: shortName, shortName, country: shortName });
const match = (over: Partial<Match> = {}): Match => ({
  id: 'M1',
  homeTeam: side('A', 'ALP'),
  awayTeam: side('B', 'BET'),
  series: { id: 'S', name: 'Cup' },
  format: 'T20',
  status: 'LIVE',
  venue: 'Ground',
  startTime: '2026-12-30T10:00:00.000Z',
  ballsPerOver: 6,
  ...over,
});

const FIRST = { teamKey: 'A', total: '160/3(120', batting: ['P1.80.60.8.2', 'P2.60.50.5.1', 'P3'], bowling: ['Q1.30.24.0.1'], partnerships: ['P1.80.60.P2.60.50.150.110'] };
const chase = (runs: number, balls: number, wickets = 0) => ({ teamKey: 'B', total: `${runs}/${wickets}(${balls}`, batting: ['Q1.20.18.2.0', 'Q2.10.12.1.0'], bowling: ['P1.20.18.0.0'], partnerships: [`Q1.20.18.Q2.10.12.${runs}.${balls}`] });

/** `n` balls of the second innings, ids rising by the ball. */
const ball = (n: number, outcome = '1'): ApiFeedRow => ({ type: 'b', id: 1000 + n, inning: 1, over: `${Math.floor((n - 1) / 6)}.${((n - 1) % 6) + 1}`, outcome, headline: 'P1 to Q1', text: 'pushed', score: `${n}/0` });
const newest = (n: number) => Array.from({ length: 10 }, (_, i) => n - i).filter((i) => i > 0).map((i) => ball(i));

interface World {
  card: unknown;
  feed: number;
  targets?: () => Promise<ReturnType<typeof briefOf>['events']>;
}
const reader = (world: World) => {
  const asked: string[] = [];
  const reads: ViewReads = {
    card: async () => {
      asked.push('card');
      if (world.card instanceof Error) throw world.card;
      return world.card;
    },
    page: async (_key, before) => {
      asked.push(`page:${before ?? ''}`);
      return newest(before === undefined ? world.feed : before - 1001);
    },
    targets: async (_key, inning) => {
      asked.push(`targets:${inning}`);
      return world.targets ? world.targets() : [];
    },
    names: async () => NAMES,
  };
  return { reads, asked };
};
const T20 = formatOf('T20');

test('a first look pages back for three overs, and the next reads only the newest page', async () => {
  const world: World = { card: [FIRST, chase(30, 30)], feed: 30 };
  const { reads, asked } = reader(world);
  const desk = new ViewDesk();
  const view = await desk.view('M1', match(), T20, reads, 0);
  assert.equal(view.balls.length, 20);
  assert.deepEqual([view.newest, view.floor], [1030, 1011]);
  assert.equal(view.innings[1]?.phase, 'CURRENT');
  assert.equal(view.innings[0]?.batting?.[0].name, 'Player P1');

  asked.length = 0;
  world.feed = 32;
  world.card = [FIRST, chase(33, 32)];
  const next = await desk.view('M1', match(), T20, reads, 2_000);
  assert.deepEqual(asked, ['card', 'page:']);
  assert.equal(next.balls.length, 22);
});

test('balls missed while nobody looked drop the older ones, so the view never hides a gap', async () => {
  const world: World = { card: [FIRST, chase(30, 30)], feed: 30 };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  await desk.view('M1', match(), T20, reads, 0);
  world.feed = 90;
  const view = await desk.view('M1', match(), T20, reads, 600_000);
  assert.deepEqual([view.newest, view.floor], [1090, 1071]);
});

test('the figures come with a live match, off the same card as the score', async () => {
  const { reads } = reader({ card: [FIRST, chase(30, 30)], feed: 30 });
  const view = await new ViewDesk().view('M1', match(), T20, reads, 0);
  const eq = view.figures?.equation;
  assert.deepEqual([eq?.at, eq?.battingId, eq?.target, eq?.need, eq?.ballsLeft, eq?.progress], [1, 'B', 161, 131, 90, 0.25]);
  assert.equal(view.figures!.win!.homePct + view.figures!.win!.awayPct, 100);
  assert.equal(view.figures?.stand.partnership?.runs, 30);

  const over = await new ViewDesk().view('M1', match({ status: 'COMPLETED' }), T20, reads, 0);
  assert.equal(over.figures, null);
  // Out of the list: finished, whatever its card looks like.
  const gone = await new ViewDesk().view('M1', null, T20, reads, 0);
  assert.equal(gone.figures, null);
  assert.equal(gone.innings[1]?.phase, 'COMPLETED');
});

test('a revised target is looked for once, and again only when that failed', async () => {
  const row = briefOf([{ type: 'tc', id: 900, inning: 1, text: 'BET needs 120 runs in 90 balls', shown: 1 }]).events;
  let fail = true;
  const world: World = {
    card: [FIRST, chase(30, 30)],
    feed: 30,
    targets: async () => {
      if (fail) throw new Error('down');
      return row;
    },
  };
  const { reads, asked } = reader(world);
  const desk = new ViewDesk();
  const at = async (now: number) => (await desk.view('M1', match(), T20, reads, now)).figures?.equation?.target;
  const looks = () => asked.filter((a) => a.startsWith('targets')).length;
  assert.equal(await at(0), 161);
  assert.equal(await at(2_000), 161);
  assert.equal(looks(), 2);
  fail = false;
  assert.equal(await at(31_000), 120);
  assert.equal(await at(33_000), 120);
  assert.equal(looks(), 3);
});

test('an older copy of the card is passed over, until it proves to be a correction', async () => {
  const world: World = { card: [FIRST, chase(30, 30)], feed: 30 };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  const runs = async (now: number) => (await desk.view('M1', match(), T20, reads, now)).innings[1]?.runs;
  assert.equal(await runs(0), 30);
  world.card = [FIRST, chase(26, 30)];
  assert.deepEqual([await runs(2_000), await runs(4_000), await runs(6_000), await runs(8_000)], [30, 30, 30, 26]);
});

test('one half failing keeps what was held of it; both failing is a failure', async () => {
  const world: World = { card: [FIRST, chase(30, 30)], feed: 30 };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  await desk.view('M1', match(), T20, reads, 0);
  world.card = new Error('down');
  world.feed = 31;
  const view = await desk.view('M1', match(), T20, reads, 2_000);
  assert.equal(view.innings[1]?.runs, 30);
  assert.equal(view.newest, 1031);
  await assert.rejects(desk.view('M1', match(), T20, { ...reads, page: async () => Promise.reject(new Error('down')) }, 4_000));
});

test('a pushed view is the newest balls only, and drops a finished innings once it has stood', async () => {
  const { reads } = reader({ card: [FIRST, chase(30, 30)], feed: 30 });
  const desk = new ViewDesk();
  const view = await desk.view('M1', match(), T20, reads, 0);
  const first = desk.tail('M1', view, 0);
  assert.equal(first.balls.length, 12);
  assert.equal(first.floor, 1019);
  assert.equal(first.story, null);
  assert.equal(first.innings[0]?.runs, 160);
  const later = desk.tail('M1', view, 60_000);
  assert.equal(later.innings[0], null);
  assert.equal(later.innings[1]?.runs, 30);
});

test('a walk that is answered with nothing keeps the rows held', async () => {
  const held = newest(12);
  assert.deepEqual(await walk('M1', { page: async () => [] }, held), held);
});

const inn = (teamId: string, over: Partial<InningsScore> = {}): InningsScore => ({ teamId, teamShortName: teamId, runs: 160, wickets: 3, overs: 20, fallOfWickets: [], ...over });

test('a story reads both innings, a Test only the one in play, and leaves super overs out', () => {
  const four = [inn('A'), inn('B'), inn('A'), inn('B')];
  assert.deepEqual(storyInnings(formatOf('TEST'), four), [3]);
  assert.deepEqual(storyInnings(T20, four), [0, 1]);
  assert.equal(storyOf(T20, four, { overs: [], events: [], balls: [] }).worms.length, 2);
  assert.equal(storyOf(formatOf('TEST'), four, { overs: [], events: [], balls: [] }).ballLimit, null);
});

test('a story says a target once, though the feed files it under both innings', () => {
  const target = (id: number, inning: number): ApiFeedRow => ({ type: 'tc', id, inning, text: 'BET needs 161 runs in 120 balls', shown: 1 });
  const story = storyOf(T20, [inn('A'), inn('B', { runs: 10, overs: 2 })], briefOf([target(900, 0), target(901, 1), { type: 't', id: 902, inning: 1, text: 'A written note' }]));
  assert.deepEqual(story.keyMoments.map((e) => [e.id, e.kind]), [['901', 'TARGET']]);
  assert.equal(story.stamp, '2:3:2');
});

test('a target revised while nobody looked is found again', async () => {
  const note = (id: number, runs: number) => briefOf([{ type: 'tc', id, inning: 1, text: `BET needs ${runs} runs in 90 balls`, shown: 1 }]).events;
  let revised = note(900, 161);
  const world: World = { card: [FIRST, chase(10, 10)], feed: 10, targets: async () => revised };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  await desk.view('M1', match(), T20, reads, 0);
  revised = [...note(1060, 100), ...revised];
  world.card = [FIRST, chase(85, 85)];
  world.feed = 85;
  const view = await desk.view('M1', match(), T20, reads, 600_000);
  assert.equal(view.figures?.equation?.target, 100);
});

test('a view with no card at all is a failure, not an empty match', async () => {
  const { reads } = reader({ card: new Error('down'), feed: 30 });
  await assert.rejects(new ViewDesk().view('M1', match(), T20, reads, 0));
});

test('overs counted in fives never pass for the match once it is read in sixes', async () => {
  const { reads } = reader({ card: [FIRST], feed: 0 });
  const desk = new ViewDesk();
  const overs = async (format: 'HUNDRED' | 'T20') => (await desk.view('M1', null, formatOf(format), reads, 0)).innings[0]?.overs;
  assert.deepEqual([await overs('HUNDRED'), await overs('T20'), await overs('HUNDRED')], [24, 20, 24]);
  await assert.rejects(new ViewDesk().view('M1', null, null, reads, 0), 'nobody says how its overs are counted');
});

test('a look is costed in full until one has got everything', async () => {
  const world: World = { card: new Error('down'), feed: 30 };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  const first = desk.cost('M1', 0);
  await desk.view('M1', match(), T20, reads, 0).catch(() => undefined);
  assert.equal(desk.cost('M1', 2_000), first);
  world.card = [FIRST, chase(30, 30)];
  await desk.view('M1', match(), T20, reads, 2_000);
  assert.ok(desk.cost('M1', 4_000) < first / 2);
});

test('the third over back is held from its first ball', async () => {
  // Wides, so eighteen deliveries end part way through an over.
  const rows = Array.from({ length: 30 }, (_, i) => ({ ...ball(30 - i), over: `${Math.floor((29 - i) / 7)}.${Math.min(((29 - i) % 7) + 1, 6)}` }));
  const got = await walk('M1', { page: async (_k, before) => rows.filter((r) => before === undefined || Number(r.id) < before).slice(0, 9) }, []);
  const overs = got.map((r) => String(r.over).split('.')[0]);
  const third = [...new Set(overs)][2];
  assert.equal(overs.filter((o) => o === third).length, 7);
});

test('a target asked for before any ball was read is asked for again', async () => {
  const note = (id: number, runs: number) => briefOf([{ type: 'tc', id, inning: 1, text: `BET needs ${runs} runs in 90 balls`, shown: 1 }]).events;
  let revised = note(900, 161);
  const world: World = { card: [FIRST, chase(10, 10)], feed: 85, targets: async () => revised };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  await desk.view('M1', match(), T20, { ...reads, page: async () => Promise.reject(new Error('down')) }, 0);
  revised = [...note(1060, 100), ...revised];
  world.card = [FIRST, chase(85, 85)];
  assert.equal((await desk.view('M1', match(), T20, reads, 600_000)).figures?.equation?.target, 100);
});

test('an empty card never replaces one with innings', async () => {
  const world: World = { card: [FIRST, chase(30, 30)], feed: 30 };
  const { reads } = reader(world);
  const desk = new ViewDesk();
  await desk.view('M1', match(), T20, reads, 0);
  world.card = {};
  for (let i = 1; i < 7; i++) assert.equal((await desk.view('M1', match(), T20, reads, i * 2_000)).innings.length, 2);
});
