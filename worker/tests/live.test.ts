import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_POLLS_PER_ADDRESS } from '../src/hubRules';
import { HUB_EVENTS_URL, HUB_KICK_URL, HUB_LIST_URL, LiveHub, MAX_READS_PER_ALARM } from '../src/live';
import { READ_DEADLINE_MS } from '../src/upstream';

// The hub against fake sockets, fake alarm storage and a scripted upstream, on mocked clocks.
Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
console.warn = console.info = () => {};

interface FakeSocket {
  attachment: { topics: string[] };
  sent: Frame[];
  deserializeAttachment(): unknown;
  serializeAttachment(a: { topics: string[] }): void;
  send(text: string): void;
  close(): void;
}

const socket = (...topics: string[]): FakeSocket => ({
  attachment: { topics },
  sent: [],
  deserializeAttachment() {
    return this.attachment;
  },
  serializeAttachment(a) {
    this.attachment = a;
  },
  send(text) {
    this.sent.push(JSON.parse(text));
  },
  close() {},
});

let sockets: FakeSocket[] = [];
let alarmAt: number | null = null;
let stored = new Map<string, unknown>();
let writes = 0;
let alarmsSet = 0;
let calls: string[] = [];
let signals: AbortSignal[] = [];
let upstream: (url: string) => Response = () => Response.json({ 0: {} });

const hub = () =>
  new LiveHub(
    {
      getWebSockets: () => sockets,
      setWebSocketAutoResponse() {},
      storage: {
        getAlarm: async () => alarmAt,
        setAlarm: async (at: number) => void (alarmsSet++, (alarmAt = at)),
        deleteAlarm: async () => void (alarmAt = null),
        get: async (k: string) => structuredClone(stored.get(k)),
        put: async (k: string, v: unknown) => void (writes++, stored.set(k, structuredClone(v))),
      },
    } as never,
    {}
  );

const turn = () => new Promise((resolve) => setImmediate(resolve));
const keyOf = (url: string) => new URL(url).searchParams.get('key');

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  sockets = [];
  alarmAt = null;
  stored = new Map();
  writes = 0;
  alarmsSet = 0;
  calls = [];
  signals = [];
  upstream = () => Response.json({ 0: {} });
  Object.assign(globalThis, {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (init?.signal) signals.push(init.signal);
      return upstream(url);
    },
  });
});

afterEach(() => mock.timers.reset());

test('a body that never finishes reading does not hold up the other topics or the next alarm', async () => {
  const stuck = socket('card:AAA1');
  const fine = socket('card:BBB2');
  sockets = [stuck, fine];
  upstream = (url) => (keyOf(url) === 'AAA1' ? new Response(new ReadableStream({ start() {} })) : Response.json({ 0: {} }));

  const live = hub();
  const run = live.alarm();
  for (let i = 0; i < 10; i++) await turn();
  // Re-armed before the stuck read can settle.
  mock.timers.tick(3_000);
  assert.ok(alarmAt !== null);
  assert.deepEqual(fine.sent.map((f) => f.type), ['card:update']);

  assert.ok(signals.every((s) => !s.aborted));
  mock.timers.tick(READ_DEADLINE_MS);
  await run;
  assert.equal(calls.length, 2);
  // The stuck read is let go, not left holding a connection.
  assert.equal(signals.filter((s) => s.aborted).length, 1);
  assert.ok(alarmAt !== null && alarmAt > Date.now());
});

test('a run sets the next alarm once, whoever joins during it, and a topic new in it is read next', async () => {
  sockets = [socket('list'), socket('matches')];
  const live = hub();
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const answer = globalThis.fetch;
  Object.assign(globalThis, { fetch: async (...args: Parameters<typeof fetch>) => (await held, answer(...args)) });
  serveList(() => ({ M1: row('1/0(0.1') }));

  // The runtime clears an alarm as it fires.
  alarmAt = null;
  const run = live.alarm();
  await settle();
  const polls = [1, 2, 3].map((n) => poll(live, 'topics=list', `2.2.2.${n}`));
  const late = poll(live, 'topics=card:M1', '3.3.3.3');
  await settle();
  assert.equal(alarmsSet, 0);
  release();
  await run;
  await settle();
  assert.ok(alarmAt !== null && alarmAt <= Date.now() + 2_000);
  assert.ok(alarmsSet <= 2, `${alarmsSet} alarms set`);

  mock.timers.tick(2_000);
  alarmAt = null;
  alarmsSet = 0;
  await live.alarm();
  assert.equal(alarmsSet, 1);
  assert.ok(alarmAt !== null);
  mock.timers.tick(30_000);
  await Promise.all([...polls, late]);
});

test('a socket swapping topics over and over wakes the hub no oftener than reading does', async () => {
  serveList(() => ({ M1: row('1/0(0.1'), M2: row('1/0(0.1') }));
  const ws = socket();
  sockets = [ws];
  const live = hub();
  const say = (type: string, topic: string) => live.webSocketMessage(ws as never, JSON.stringify({ type, topics: [topic] }));
  let runs = 0;
  alarmsSet = 0;
  for (let i = 0; i < 60; i++) {
    const [on, off] = i % 2 ? ['card:M1', 'card:M2'] : ['card:M2', 'card:M1'];
    await say('unsubscribe', off);
    await say('subscribe', on);
    if (alarmAt !== null && alarmAt <= Date.now()) {
      alarmAt = null;
      runs += 1;
      await live.alarm();
    }
    mock.timers.tick(500);
  }
  assert.ok(runs >= 10 && runs <= 16, `${runs} runs in 30s`);
  assert.ok(alarmsSet <= 2 * runs + 2, `${alarmsSet} alarms set`);
});

test('nor does one that asks and takes it back each time, with nobody else there', async () => {
  serveList(() => ({ M1: row('1/0(0.1') }));
  const ws = socket();
  sockets = [ws];
  const live = hub();
  let runs = 0;
  for (let i = 0; i < 60; i++) {
    for (const type of ['subscribe', 'unsubscribe']) await live.webSocketMessage(ws as never, JSON.stringify({ type, topics: ['list'] }));
    if (alarmAt !== null && alarmAt <= Date.now()) {
      alarmAt = null;
      runs += 1;
      await live.alarm();
    }
    mock.timers.tick(500);
  }
  assert.ok(runs >= 10 && runs <= 16, `${runs} runs in 30s`);
});

test('a topic whose read took a while is read again by the next run, not the one after', async () => {
  serveList(() => ({ M1: row('1/0(0.1') }));
  sockets = [socket('card:M1')];
  const live = hub();
  const answer = globalThis.fetch;
  const reads: number[] = [];
  Object.assign(globalThis, {
    fetch: async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('getSC4')) reads.push(Date.now());
      mock.timers.tick(400);
      return answer(...args);
    },
  });
  for (let i = 0; i < 5; i++) {
    alarmAt = null;
    await live.alarm();
    mock.timers.tick(Math.max(0, alarmAt! - Date.now()));
  }
  assert.equal(reads.length, 5);
  assert.ok(reads[4] - reads[0] <= 4 * 2_500, `${reads[4] - reads[0]}ms over four gaps`);
});

test('readers coming back in a quiet spell do not wake the hub early, and one with nothing to follow still leaves an alarm', async () => {
  serveList(() => ({ M1: row('1/0(0.1') }));
  sockets = [socket('list')];
  const live = hub();
  for (let i = 0; i < 70; i++) {
    mock.timers.tick(30_000);
    alarmAt = null;
    await live.alarm();
  }
  const due = alarmAt!;
  assert.ok(due >= Date.now() + 10_000);
  alarmsSet = 0;
  const seq = sockets[0].sent[0];
  const polls = [1, 2, 3].map((n) => poll(live, `epoch=${seq.epoch}&topics=list@${seq.seq}`, `2.2.2.${n}`));
  await settle();
  assert.deepEqual([alarmsSet, alarmAt], [0, due]);
  mock.timers.tick(30_000);
  await Promise.all(polls);

  alarmAt = null;
  sockets = [];
  await hub().webSocketMessage(socket() as never, JSON.stringify({ type: 'subscribe', topics: ['nonsense'] }));
  assert.ok(Number.isFinite(alarmAt));
});

test('the list stays on 2s reads between balls while a match is in play, and slows at a break or once no score moves', async () => {
  let body: object = { M1: row('90/4(18.2') };
  serveList(() => body);
  for (const topic of ['list', 'events']) {
    body = { M1: row('90/4(18.2') };
    sockets = [socket(topic)];
    const live = hub();
    const run = async (reads: number) => {
      const gaps: number[] = [];
      for (let i = 0; i < reads; i++) {
        await live.alarm();
        gaps.push(alarmAt! - Date.now());
        mock.timers.tick(gaps[i]);
      }
      return gaps;
    };

    // Four minutes with no ball, a ball, then eight more: the ten minutes run from the last ball.
    assert.deepEqual(new Set(await run(120)), new Set([2_000]), topic);
    body = { M1: row('91/4(18.3') };
    assert.deepEqual(new Set(await run(240)), new Set([2_000]), topic);

    // Left LIVE with nothing bowled.
    assert.equal((await run(150)).at(-1), 30_000, topic);

    body = { M1: row('92/4(18.4') };
    assert.equal((await run(60)).at(-1), 2_000, topic);
    body = { M1: row('92/4(18.4', lunch) };
    assert.ok((await run(30)).at(-1)! >= 10_000, topic);
  }
});

test('a match left LIVE with nothing bowled is not in play again when the hub restarts, or when another match pauses or moves in the list', async () => {
  const stuck = row('90/4(18.2');
  let body: object = { M1: stuck, M2: row('10/0(3.0') };
  serveList(() => body);
  sockets = [socket('list')];
  let live = hub();
  const run = async (reads: number) => {
    let gap = 0;
    for (let i = 0; i < reads; i++) {
      await live.alarm();
      gap = alarmAt! - Date.now();
      mock.timers.tick(gap);
    }
    return gap;
  };
  assert.equal(await run(200), 2_000);
  // M2 bats on after M1 has stopped, then goes to lunch.
  for (let i = 1; i < 6; i++) {
    body = { M1: stuck, M2: row(`1${i}/0(3.${i}`) };
    await run(60);
  }
  body = { M2: row('15/0(3.5', lunch), M1: stuck };
  assert.ok((await run(20)) >= 10_000);
  await settle();

  const kept = stored.get('play');
  live = hub();
  assert.ok((await run(20)) >= 10_000);
  assert.equal(stored.get('play'), kept, 'nothing new to store');
  body = { M1: row('91/4(18.3'), M2: row('15/0(3.5', lunch) };
  assert.equal(await run(60), 2_000);
});

test('one alarm refreshes at most the cap; the rest go first on the next', async () => {
  const keys = Array.from({ length: MAX_READS_PER_ALARM + 10 }, (_, i) => `K${i}`);
  sockets = [socket(...keys.slice(0, 30).map((k) => `card:${k}`)), socket(...keys.slice(30).map((k) => `card:${k}`))];
  const live = hub();

  await live.alarm();
  assert.equal(calls.length, MAX_READS_PER_ALARM);
  const first = new Set(calls.map(keyOf));

  calls = [];
  await live.alarm();
  assert.equal(calls.length, 10);
  for (const url of calls) assert.ok(!first.has(keyOf(url)));
});

test('a failing topic tells its subscribers it is stale, and its next update marks it live again', async () => {
  const reader = socket('card:AAA1');
  sockets = [reader];
  const live = hub();

  await live.alarm();
  assert.deepEqual(reader.sent.map((f) => f.type), ['card:update']);

  upstream = () => new Response('busy', { status: 500 });
  for (let i = 0; i < 2; i++) {
    mock.timers.tick(60_000);
    await live.alarm();
  }
  assert.deepEqual(reader.sent.map((f) => f.type), ['card:update', 'topic:stale']);
  assert.equal(reader.sent[1].topic, 'card:AAA1');

  // The same body as before still goes out: it is the client's signal that the topic is back.
  upstream = () => Response.json({ 0: {} });
  mock.timers.tick(60_000);
  await live.alarm();
  assert.deepEqual(reader.sent.map((f) => f.type), ['card:update', 'topic:stale', 'card:update']);

  mock.timers.tick(60_000);
  await live.alarm();
  assert.equal(reader.sent.length, 3);
});

test('a match that moves on one topic has its slowed ones read again at once', async () => {
  const feedOf = (id: number) => [{ type: 'b', id, o: `65.${id}` }];
  let card = { 0: { d: '248/5(390' } };
  let feed = feedOf(1);
  upstream = (url) => Response.json(url.includes('getBallFeeds') ? feed : card);
  const reader = socket('card:AAA1', 'feed:AAA1');
  sockets = [reader];
  const live = hub();

  // A quiet spell: the card is then due in 30s, the feed sooner or later than that.
  for (let i = 0; i < 90; i++) {
    mock.timers.tick(30_000);
    await live.alarm();
  }
  card = { 0: { d: '249/5(391' } };
  mock.timers.tick(30_000);
  await live.alarm();
  // The feed row is posted a moment after the card, so this round's read missed it.
  feed = feedOf(2);
  reader.sent = [];
  mock.timers.tick(2_000);
  await live.alarm();
  assert.deepEqual(reader.sent.map((f) => f.topic), ['feed:AAA1']);
});

const poll = (live: LiveHub, query: string, address = '1.1.1.1') =>
  live.fetch(new Request(`https://hub/live?${query}`, { headers: { 'x-hub-address': address } }) as never);
type Frame = { type: string; topic: string; epoch: string; seq: number; prev?: number; changed?: object; removed?: string[]; data?: object };
const framesOf = async (res: Response) => ((await res.json()) as { frames: Frame[] }).frames;
const settle = async () => {
  for (let i = 0; i < 10; i++) await turn();
};

test('a plain GET is held until a topic moves, then gets only what it missed', async () => {
  const list = (body: object) => (upstream = () => Response.json(body));
  list({ AAA1: { a: 'one' }, BBB2: { a: 'two' }, CCC3: { a: 'three' } });
  const live = hub();

  const first = poll(live, 'topics=matches');
  await settle();
  assert.ok(alarmAt !== null);
  await live.alarm();
  mock.timers.tick(300);
  const [snapshot] = await framesOf(await first);
  assert.equal(snapshot.type, 'matches:snapshot');
  assert.deepEqual(Object.keys(snapshot.data!), ['AAA1', 'BBB2', 'CCC3']);

  // Two updates with nobody waiting: the next poll gets both in one diff, straight away.
  list({ AAA1: { a: 'ONE' }, BBB2: { a: 'two' }, CCC3: { a: 'three' } });
  mock.timers.tick(2_000);
  await live.alarm();
  list({ AAA1: { a: 'ONE' }, BBB2: { a: 'TWO' } });
  mock.timers.tick(2_000);
  await live.alarm();
  const [diff] = await framesOf(await poll(live, `epoch=${snapshot.epoch}&topics=matches@${snapshot.seq}`));
  assert.equal(diff.type, 'matches:update');
  assert.equal(diff.prev, snapshot.seq);
  assert.deepEqual(Object.keys(diff.changed!).sort(), ['AAA1', 'BBB2']);
  assert.deepEqual(diff.removed, ['CCC3']);

  // Up to date: held, and empty once the hold runs out.
  let done = false;
  const held = poll(live, `epoch=${diff.epoch}&topics=matches@${diff.seq}`).then((r) => ((done = true), r));
  await settle();
  mock.timers.tick(24_000);
  await settle();
  assert.equal(done, false);
  mock.timers.tick(1_000);
  assert.deepEqual(await framesOf(await held), []);

  // A seq from another hub means nothing here.
  assert.equal((await framesOf(await poll(live, `epoch=other&topics=matches@${diff.seq}`)))[0].type, 'matches:snapshot');
});

test('polled topics stop refreshing once nobody has asked for a while', async () => {
  const live = hub();
  const held = poll(live, 'topics=matches');
  await settle();
  await live.alarm();
  mock.timers.tick(300);
  await held;
  mock.timers.tick(60_000);
  calls = [];
  await live.alarm();
  assert.equal(calls.length, 0);
  assert.equal(alarmAt, null);
});

test('a long poll names a real topic, and one address cannot hold every slot', async () => {
  const live = hub();
  assert.equal((await poll(live, 'topics=nonsense')).status, 400);
  const open = Array.from({ length: MAX_POLLS_PER_ADDRESS }, () => poll(live, 'topics=matches'));
  await settle();
  assert.equal((await poll(live, 'topics=matches')).status, 503);
  const other = poll(live, 'topics=matches', '2.2.2.2');
  await settle();
  mock.timers.tick(25_000);
  for (const res of await Promise.all([...open, other])) assert.equal(res.status, 200);
});

// ---------------------------------------------------------------- The decoded list

const NAMED = { t: [{ f_key: 'T1', n: 'India', sn: 'IND' }, { f_key: 'T2', n: 'Australia', sn: 'AUS' }], v: [], s: [], p: [], u: [] };
const row = (score: string, over: object = {}) => ({ b: 'T1', c: 'T2', q: '^S1', v: 'V1', fo: 'Test', n: 6, d: 1, ti: 900_000, j: score, ...over });
const lunch = { a: '$c', res: 'Lunch Break' };
type Decoded = Record<string, { homeTeam: { shortName: string }; status: string; note: { label: string } | null; scorecard: { innings: { runs: number }[] } }>;
const lists = () => calls.filter((url) => url.includes('getLiveMatches')).length;
const serveList = (body: () => object, names: () => Response = () => Response.json(NAMED)) =>
  (upstream = (url) => (url.includes('mapping') ? names() : Response.json(body())));

test('the decoded list goes out as a snapshot then diffs, on one upstream read with the raw one', async () => {
  let score = '90/4(18.2';
  serveList(() => ({ M1: row(score), M2: row('10/0(3.0'), STUB: {} }));
  const now = socket('list');
  const before = socket('matches');
  sockets = [now, before];
  const live = hub();
  await live.alarm();
  assert.equal(lists(), 1);
  const [snapshot] = now.sent;
  assert.deepEqual([snapshot.type, snapshot.topic], ['matches:snapshot', 'list']);
  const { M1, ...rest } = snapshot.data as Decoded;
  assert.deepEqual([M1.homeTeam.shortName, M1.status, M1.scorecard.innings[0].runs, Object.keys(rest)], ['IND', 'LIVE', 90, ['M2']]);
  assert.equal((before.sent[0].data as Record<string, { firstInningsScore: string }>).M1.firstInningsScore, '90/4(18.2');

  score = '91/4(18.3';
  mock.timers.tick(2_000);
  await live.alarm();
  assert.equal(lists(), 2);
  assert.deepEqual([now.sent[1].type, now.sent[1].prev, Object.keys(now.sent[1].changed!)], ['matches:update', snapshot.seq, ['M1']]);
  assert.deepEqual(Object.keys(before.sent[1].changed!), ['M1']);

  mock.timers.tick(2_000);
  await live.alarm();
  assert.equal(now.sent.length, 2, 'nothing changed, nothing sent');
});

test('a break the score has played through is gone for everyone, a page just opened included', async () => {
  let score = '90/4(18.2';
  serveList(() => ({ M1: row(score, lunch) }));
  const reader = socket('list');
  sockets = [reader];
  const live = hub();
  await live.alarm();
  assert.equal((reader.sent[0].data as Decoded).M1.note?.label, 'Lunch Break');

  score = '94/4(19.0';
  mock.timers.tick(2_000);
  await live.alarm();
  assert.equal((reader.sent[1].changed as Decoded).M1.note, null);

  const reads = lists();
  const asked = await Promise.all([1, 2].map(async () => (await (await live.fetch(new Request(HUB_LIST_URL) as never)).json()) as Decoded));
  for (const list of asked) assert.equal(list.M1.note, null);
  assert.equal(lists(), reads, 'answered from the read just made');

  mock.timers.tick(1_900);
  await live.fetch(new Request(HUB_LIST_URL) as never);
  assert.equal(lists(), reads + 1);
});

test('names that cannot be read hold up the decoded list only', async () => {
  serveList(() => ({ M1: { ...row('1/0(0.1'), b: 'NEW1' } }), () => new Response('busy', { status: 500 }));
  const now = socket('list');
  const before = socket('matches');
  sockets = [now, before];
  const live = hub();
  for (let i = 0; i < 2; i++) {
    await live.alarm();
    mock.timers.tick(10_000);
  }
  assert.deepEqual(now.sent.map((f) => f.type), ['topic:stale']);
  assert.deepEqual(before.sent.map((f) => f.type), ['matches:snapshot']);
  assert.equal((await live.fetch(new Request(HUB_LIST_URL) as never)).status, 502);
});

test('a read held up by its names never lands over a later one', async () => {
  // Past the rest a failed read in another test left behind.
  mock.timers.tick(60_000);
  let score = '94/4(19.0';
  let release: (r: Response) => void = () => {};
  const slow = new Promise<Response>((resolve) => (release = resolve));
  let named = 0;
  Object.assign(globalThis, {
    fetch: async (input: RequestInfo | URL) =>
      String(input instanceof Request ? input.url : input).includes('mapping')
        ? named++ === 0 ? slow : Response.json({ ...NAMED, t: [{ f_key: 'SLOW', n: 'Slow', sn: 'SLO' }] })
        : Response.json({ M1: { ...row(score, lunch), b: 'SLOW' } }),
  });
  const live = hub();
  const ask = async () => (await (await live.fetch(new Request(HUB_LIST_URL) as never)).json()) as Decoded;
  const first = ask();
  await settle();
  score = '95/4(19.1';
  mock.timers.tick(2_000);
  assert.equal((await ask()).M1.scorecard.innings[0].runs, 95);
  release(Response.json(NAMED));
  assert.equal((await first).M1.scorecard.innings[0].runs, 95);
  assert.equal((await ask()).M1.note?.label, 'Lunch Break', 'the older score was not taken for play');
});

test('what was seen of a break outlives the hub, whose memory goes whenever it is idle', async () => {
  // Words only, no code: shown once the score has stood still for a while.
  serveList(() => ({ M1: row('90/4(18.2', { res: 'Stumps' }) }));
  const ask = async (live: LiveHub) => ((await (await live.fetch(new Request(HUB_LIST_URL) as never)).json()) as Decoded).M1.note?.label ?? null;
  const seen: Array<string | null> = [];
  for (let i = 0; i < 40; i++) {
    seen.push(await ask(hub()));
    await settle();
    mock.timers.tick(30_000);
  }
  const from = seen.indexOf('Stumps');
  assert.equal(from, 5);
  assert.ok(seen.slice(from).every((label) => label === 'Stumps'));
  assert.ok(writes <= 21, `${writes} writes in 20 minutes`);

  // Hours later the same words are a new day's, judged from the start.
  mock.timers.tick(8 * 60 * 60_000);
  assert.equal(await ask(hub()), null);
});

test('a break played through stays gone after a restart, and is not written down ball by ball', async () => {
  let ball = 0;
  serveList(() => ({ M1: row(`9${ball % 10}/4(${18 + ball}.0`, lunch) }));
  let live = hub();
  const ask = async () => ((await (await live.fetch(new Request(HUB_LIST_URL) as never)).json()) as Decoded).M1.note;
  assert.ok(await ask());
  for (ball = 1; ball <= 20; ball++) {
    mock.timers.tick(2_000);
    assert.equal(await ask(), null);
    await settle();
  }
  assert.ok(writes <= 5, `${writes} writes`);
  live = hub();
  mock.timers.tick(2_000);
  assert.equal(await ask(), null);
});

test('a label played through is believed again after an hour of no play, though the hub restarts all along', async () => {
  let ball = 0;
  serveList(() => ({ M1: row(`9${ball}/4(${18 + ball}.0`, lunch) }));
  const ask = async (live: LiveHub) => ((await (await live.fetch(new Request(HUB_LIST_URL) as never)).json()) as Decoded).M1.note;
  const live = hub();
  for (ball = 0; ball < 9; ball++) {
    await ask(live);
    await settle();
    mock.timers.tick(20_000);
  }
  const shown: boolean[] = [];
  for (let i = 0; i < 160; i++) {
    shown.push(Boolean(await ask(hub())));
    await settle();
    mock.timers.tick(30_000);
  }
  const minutes = shown.indexOf(true) / 2;
  assert.ok(minutes >= 55 && minutes <= 72, `${minutes} minutes`);
  assert.ok(shown.slice(minutes * 2).every(Boolean));
});

test('names that hang hold the other topics up only briefly', async () => {
  mock.timers.tick(10 * 60_000);
  Object.assign(globalThis, {
    fetch: async (input: RequestInfo | URL) =>
      String(input instanceof Request ? input.url : input).includes('mapping')
        ? new Promise<Response>(() => {})
        : Response.json({ M1: { ...row('1/0(0.1'), b: 'HUNG' } }),
  });
  sockets = [socket('list'), socket('matches')];
  let done = false;
  const run = hub().alarm().then(() => (done = true));
  await settle();
  mock.timers.tick(4_000);
  await settle();
  assert.ok(done);
  await run;
});

test('the hourly check restarts a hub whose alarm was lost, and costs a working or empty one nothing', async () => {
  const kick = async () => assert.equal((await hub().fetch(new Request(HUB_KICK_URL) as never)).status, 204);
  await kick();
  assert.equal(alarmsSet, 0, 'nobody connected');

  sockets = [socket('list')];
  await kick();
  assert.equal(alarmAt, Date.now());
  assert.equal(alarmsSet, 1);

  alarmAt = Date.now() + 30_000;
  await kick();
  assert.equal(alarmsSet, 1, 'already set');

  alarmAt = Date.now() - 60_000;
  await kick();
  assert.equal(alarmsSet, 2, 'left overdue');
});

test('the hourly check leaves a run under way to set its own next alarm', async () => {
  sockets = [socket('card:AAA1')];
  upstream = () => new Response(new ReadableStream({ start() {} }));
  const live = hub();
  const run = live.alarm();
  for (let i = 0; i < 10; i++) await turn();
  alarmAt = null;
  await live.fetch(new Request(HUB_KICK_URL) as never);
  assert.equal(alarmsSet, 0);
  mock.timers.tick(READ_DEADLINE_MS);
  await run;
});

const FEED = [
  { type: 'b', id: 990_002, inning: 0, o: '18.2', b: '6', c1: 'A to B', c2: 'over long on', s: '90/4' },
  { type: 'b', id: 990_001, inning: 0, o: '18.1', b: '0', c1: 'A to B', c2: 'left', s: '84/4' },
];
const CARD = [{ c: 'T1', b: ['K1.50.60.4.1', 'K2.30.40.2.0'], d: '90/4(110' }];
const servePlay = (list: () => object, feed: () => object[] = () => FEED) =>
  (upstream = (url) => {
    if (url.includes('mapping')) return Response.json(NAMED);
    if (url.includes('getBallFeeds')) return Response.json(feed());
    return Response.json(url.includes('getSC4') ? CARD : list());
  });
const readsOf = (path: string) => calls.filter((url) => url.includes(path)).length;

test('a match topic, its alerts and the raw ones for older pages share one read of the card and the feed', async () => {
  // Past the rest a names failure in an earlier test left behind.
  mock.timers.tick(60 * 60_000);
  servePlay(() => ({ M1: row('90/4(18.2') }));
  const now = socket('list', 'match:M1', 'balls:M1');
  const before = socket('matches', 'card:M1', 'feed:M1');
  sockets = [now, before];
  const live = hub();
  await live.alarm();
  assert.deepEqual([lists(), readsOf('getSC4')], [1, 1]);
  const view = now.sent.find((f) => f.type === 'match:update')!.data as { innings: unknown[]; balls: { id: string }[]; story: unknown };
  assert.equal(view.innings.length, 1);
  assert.deepEqual(view.balls.map((b) => b.id), ['990002', '990001']);
  assert.equal(view.story, null);
  assert.deepEqual((now.sent.find((f) => f.type === 'balls:update')!.data as { key: string }[]).map((e) => e.key), ['six:M1:990002']);
  assert.deepEqual(before.sent.map((f) => f.type).sort(), ['card:update', 'feed:update', 'matches:snapshot']);
});

test('events go out as they are seen, and what was seen outlives the hub', async () => {
  let score = '90/4(18.2';
  serveList(() => ({ M1: row(score) }));
  const reader = socket('events');
  sockets = [reader];
  await hub().alarm();
  await settle();
  assert.deepEqual(reader.sent[0].data, []);
  assert.equal(writes, 1);

  score = '91/5(18.4';
  mock.timers.tick(20_000);
  const live = hub();
  await live.alarm();
  assert.deepEqual((reader.sent[1].data as { key: string }[]).map((e) => e.key), ['wkt:M1:T1:1:5']);

  mock.timers.tick(2_000);
  await live.alarm();
  assert.equal(reader.sent.length, 2, 'nothing new, nothing sent');
});

test('a match topic goes on while the list cannot be read', async () => {
  let down = false;
  servePlay(() => ({ M1: row('90/4(18.2') }));
  const play = upstream;
  upstream = (url) => (down && url.includes('getLiveMatches') ? new Response('busy', { status: 500 }) : play(url));
  const reader = socket('match:M1');
  sockets = [reader];
  const live = hub();
  await live.alarm();
  down = true;
  for (let i = 0; i < 3; i++) {
    mock.timers.tick(2_000);
    await live.alarm();
  }
  assert.deepEqual(reader.sent.map((f) => f.type), ['match:update']);
});

test('a match topic does not wait out a list that hangs', async () => {
  let hung = false;
  servePlay(() => ({ M1: row('90/4(18.2') }));
  const play = upstream;
  upstream = (url) => (hung && url.includes('getLiveMatches') ? new Promise<Response>(() => {}) : play(url));
  sockets = [socket('match:M1')];
  const live = hub();
  await live.alarm();
  hung = true;
  mock.timers.tick(2_000);
  const run = live.alarm();
  await settle();
  mock.timers.tick(1_500);
  await run;
  assert.equal(readsOf('getSC4'), 2);
});

test('a reader with no live channel is told the same events', async () => {
  serveList(() => ({ M1: row('90/4(18.2') }));
  const res = await hub().fetch(new Request(HUB_EVENTS_URL));
  assert.deepEqual([res.status, await res.json()], [200, []]);
});

test('a hub with no list yet waits out one hung read of it, not one per match', async () => {
  servePlay(() => ({ M1: row('90/4(18.2') }));
  const play = upstream;
  upstream = (url) => (url.includes('getLiveMatches') ? new Promise<Response>(() => {}) : play(url));
  sockets = [socket(...Array.from({ length: 12 }, (_, i) => `balls:M${i}`))];
  const run = hub().alarm();
  await settle();
  mock.timers.tick(READ_DEADLINE_MS + 100);
  await run;
  assert.equal(lists(), 1);
});
