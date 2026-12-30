import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventBoard, feedEvents } from '../src/match/events';
import type { InningsScore, Match } from '../src/shared';

const team = (id: string) => ({ id, name: id, shortName: id, country: id });
const inn = (teamId: string, runs: number, wickets: number, overs: number, extra: Partial<InningsScore> = {}): InningsScore => ({ teamId, teamShortName: teamId, inningsNumber: 1, runs, wickets, overs, ...extra });
const match = (over: Partial<Match> = {}): Match => ({
  id: 'M1',
  homeTeam: team('PAK'),
  awayTeam: team('ENG'),
  series: { id: 'S1', name: 'Cup' },
  format: 'T20',
  status: 'LIVE',
  venue: 'Lahore',
  startTime: '2026-09-25T10:00:00.000Z',
  ballsPerOver: 6,
  ...over,
});
const chase = (runs: number, wickets: number, overs: number) =>
  match({ scorecard: { innings: [inn('ENG', 197, 8, 20, { phase: 'COMPLETED' }), inn('PAK', runs, wickets, overs, { phase: 'CURRENT' })] } });

/** A board that is shown one match after another, two seconds apart unless told, and says what was new. */
function watch(board = new EventBoard()) {
  let now = 1_000_000;
  let said = 0;
  return {
    board,
    see(m: Match, after = 2_000) {
      now += after;
      const events = board.look({ [m.id]: m }, now);
      const fresh = events.slice(said);
      said = events.length;
      return fresh;
    },
  };
}
const keys = (events: Array<{ key: string }>) => events.map((e) => e.key);

test('start, wicket, tight chase and result are said once, and nothing on a first look', () => {
  const w = watch();
  assert.deepEqual(w.see(match({ status: 'UPCOMING' })), []);
  assert.deepEqual(keys(w.see(match())), ['start:M1']);

  const c = watch();
  assert.deepEqual(c.see(chase(142, 4, 17.3)), []);
  assert.deepEqual(keys(c.see(chase(142, 5, 17.4))), ['wkt:M1:PAK:1:5']);
  assert.deepEqual(c.see(chase(142, 5, 17.4)), []);
  // Corrected down and back up: the same wicket.
  assert.deepEqual(c.see(chase(142, 4, 17.4)), []);
  assert.deepEqual(c.see(chase(142, 5, 17.4)), []);

  const t = watch();
  t.see(chase(150, 2, 15));
  const [tight] = t.see(chase(151, 2, 16));
  assert.equal(tight.key, 'chase:M1:96');
  assert.deepEqual([tight.trigger, tight.title], ['CLOSE_CHASE', 'PAK need 47 from 24']);
});

test('a result waits a while for its line, then goes without one', () => {
  const w = watch();
  w.see(chase(142, 5, 17.4));
  const done = { ...chase(142, 10, 18), status: 'COMPLETED' as const };
  assert.deepEqual(w.see({ ...done, result: null }), []);
  const [said] = w.see({ ...done, result: 'ENG won by 55 runs' });
  assert.deepEqual([said.key, said.title], ['result:M1', 'ENG won by 55 runs']);

  const late = watch();
  late.see(chase(142, 5, 17.4));
  late.see({ ...done, result: null });
  assert.equal(late.see({ ...done, result: null }, 181_000)[0].title, 'PAK vs ENG has finished');
});

test("a team's 50 and 100 carry push's keys, the higher when both pass at once", () => {
  const m = (runs: number) => match({ scorecard: { innings: [inn('PAK', runs, 2, 10, { phase: 'CURRENT' })] } });
  const w = watch();
  w.see(m(48));
  assert.deepEqual(keys(w.see(m(51))), ['team:M1:PAK:1:50']);
  assert.deepEqual(w.see(m(60)), []);
  const both = watch();
  both.see(m(45));
  assert.deepEqual(keys(both.see(m(104))), ['team:M1:PAK:1:100']);
});

test('a second rain delay is said again after an over, a break only once', () => {
  const rain = { label: 'Rain Delay', kind: 'DELAY' as const, paused: true };
  const drinks = { label: 'Drinks Break', kind: 'BREAK' as const, paused: true };
  const at = (overs: number, note: Match['note'] = null) => match({ note, scorecard: { innings: [inn('PAK', 40, 1, overs, { phase: 'CURRENT' })] } });
  const w = watch();
  const stops = (overs: number, note: Match['note']) => {
    w.see(at(overs));
    return w.see(at(overs, note)).filter((e) => e.trigger === 'STOPPAGE').length;
  };
  assert.equal(stops(5.2, rain), 1);
  // The last ball lands late: the label drops out and comes back.
  assert.equal(stops(5.3, rain), 0);
  assert.equal(stops(9.1, rain), 1);
  assert.equal(stops(9.1, drinks), 1);
  assert.equal(stops(14, drinks), 0, 'a label left up through play is not a second break');
});

test('what was seen outlives the board, but not a long gap', () => {
  const w = watch();
  w.see(chase(142, 4, 17.3));
  const kept = w.board.toKeep()!;
  assert.equal(w.board.toKeep(), null, 'nothing new to store');

  const again = new EventBoard();
  again.restore(structuredClone(kept));
  assert.deepEqual(keys(again.look({ M1: chase(142, 5, 17.4) }, kept.at + 30_000)), ['wkt:M1:PAK:1:5']);

  const late = new EventBoard();
  late.restore(structuredClone(kept));
  assert.deepEqual(late.look({ M1: chase(142, 8, 19) }, kept.at + 6 * 60_000), []);
});

test("sixes, fours and batters' marks are read off a feed page, each dated by its ball", () => {
  const events = feedEvents(match(), [
    { type: 'pm', id: 1003, inning: 1, name: 'Babar Azam', playerKey: '^BA', text: 'Scored 50 in 31 Balls', runs: 50 },
    { type: 'b', id: 1002, inning: 1, over: '9.2', outcome: '6', headline: 'A to B', text: 'over long on' },
    { type: 'b', id: 1001, inning: 1, over: '9.1', outcome: '4wd', headline: 'A to B', text: 'down leg' },
    { type: 'b', id: 1000, inning: 1, over: '9.0', outcome: '4', headline: 'A to B', text: 'cut' },
    { type: 'tm', id: 999, inning: 1, name: 'Pakistan', text: 'Scored 100 in 9.0 overs', runs: 100 },
  ]);
  assert.deepEqual(events.map((e) => [e.key, e.trigger, e.at]), [
    ['ms:M1:BA:1:50', 'FIFTY', 1003],
    ['six:M1:1002', 'SIX', 1002],
    ['four:M1:1000', 'FOUR', 1000],
  ]);
  assert.deepEqual([events[0].player, events[0].playerId], ['Babar Azam', 'BA']);
});

test('a match missing from one answer is still followed when it is back', () => {
  const board = new EventBoard();
  board.look({ M1: chase(142, 4, 17.3) }, 1_000_000);
  board.look({}, 1_002_000);
  assert.deepEqual(keys(board.look({ M1: chase(142, 5, 17.4) }, 1_004_000)), ['wkt:M1:PAK:1:5']);

  board.look({}, 1_006_000);
  for (let now = 1_060_000; now < 1_400_000; now += 60_000) board.look({}, now);
  assert.equal(board.look({ M1: chase(150, 6, 18.4) }, 1_420_000).length, 1, 'gone too long: only learned');
});

test('the stored copy is dated again through a quiet spell, so a restart misses nothing', () => {
  const board = new EventBoard();
  const upcoming = match({ status: 'UPCOMING' });
  let kept = null as ReturnType<EventBoard['toKeep']>;
  let writes = 0;
  for (let now = 1_000_000; now <= 1_600_000; now += 30_000) {
    board.look({ M1: upcoming }, now);
    const next = board.toKeep();
    if (next) [kept, writes] = [next, writes + 1];
  }
  assert.equal(writes, 11);
  const after = new EventBoard();
  after.restore(kept!);
  assert.deepEqual(keys(after.look({ M1: match() }, 1_630_000)), ['start:M1']);
});
