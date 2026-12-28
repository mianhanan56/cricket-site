import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_POLLS_PER_ADDRESS } from '../src/hubRules';
import { LiveHub, MAX_REFRESHES_PER_ALARM } from '../src/live';
import { READ_DEADLINE_MS } from '../src/upstream';

// The hub against fake sockets, fake alarm storage and a scripted upstream, on mocked clocks.
Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });
console.warn = console.info = () => {};

interface FakeSocket {
  attachment: { topics: string[] };
  sent: { type: string; topic: string }[];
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
        setAlarm: async (at: number) => void (alarmAt = at),
        deleteAlarm: async () => void (alarmAt = null),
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

test('one alarm refreshes at most the cap; the rest go first on the next', async () => {
  const keys = Array.from({ length: MAX_REFRESHES_PER_ALARM + 10 }, (_, i) => `K${i}`);
  sockets = [socket(...keys.slice(0, 30).map((k) => `card:${k}`)), socket(...keys.slice(30).map((k) => `card:${k}`))];
  const live = hub();

  await live.alarm();
  assert.equal(calls.length, MAX_REFRESHES_PER_ALARM);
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
type Frame = { type: string; epoch: string; seq: number; prev?: number; changed?: object; removed?: string[]; data?: object };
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
