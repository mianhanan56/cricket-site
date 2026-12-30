import { beforeEach, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Follows } from '../lib/follows';

// The real sign-up code against a scripted browser and Worker.
const KEY = Buffer.alloc(65, 4).toString('base64url');
const store = new Map<string, string>();
let permission: NotificationPermission;
let sub: { endpoint: string; options: { applicationServerKey: ArrayBuffer } } | null;
let made: number;
/** What the Worker holds: address → teams. */
let held: Map<string, string[]>;
let reply: (path: string) => number | 'lost' | 'lost-after' | 'offline';
let posts: string[];
/** How many keys the Worker keeps, and whether its answer can't be read. */
let room: number;
let old: boolean;
let key: string;

const manager = {
  getSubscription: async () => sub,
  subscribe: async (o: { applicationServerKey: Uint8Array }) => {
    const endpoint = `e${++made}`;
    const own = { endpoint, options: { applicationServerKey: o.applicationServerKey.slice().buffer }, toJSON: () => ({ endpoint, keys: {} }), unsubscribe: async () => (sub === own && (sub = null), true) };
    return (sub = own as never);
  },
};
const registration = { pushManager: manager };
let ready: Promise<unknown>;
let installing: object | null;
let loading: boolean;
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { PushManager: class {}, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } }),
  Notification: class { static get permission() { return permission; } },
  fetch: async (url: string, init?: { body: string }) => {
    const path = url.split('/push/')[1];
    if (path === 'key') return Response.json({ key });
    const body = JSON.parse(init!.body) as { endpoint: string; wants?: Record<string, string[]> };
    posts.push(`${path} ${body.endpoint}`);
    const r = reply(path);
    if (r === 'offline') throw new TypeError('network');
    const wants = Object.fromEntries(Object.entries(body.wants ?? {}).slice(0, room));
    const kept = teamsOf(wants);
    if (r === 200 || r === 'lost-after') {
      if (path === 'subscribe') held.set(body.endpoint, kept);
      else held.delete(body.endpoint);
    }
    if (r === 'lost' || r === 'lost-after') throw new TypeError('network');
    if (old) return new Response('', { status: r });
    return Response.json(r === 200 && path === 'subscribe' ? wants : {}, { status: r });
  },
});
(window as unknown as { Notification: unknown }).Notification = Notification;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Chrome', platform: 'Linux', maxTouchPoints: 0, serviceWorker: { get ready() { return ready; }, getRegistration: async () => ({ ...registration, installing }) } },
});

Object.assign(globalThis, { document: { visibilityState: 'visible', get readyState() { return loading ? 'interactive' : 'complete'; } } });

const teamsOf = (wants: Record<string, string[]> | undefined) => Object.keys(wants ?? {}).filter((k) => k.startsWith('t:')).map((k) => k.slice(2));
const follow = (...ids: string[]) => ({ teams: ids.map((id) => ({ id, name: id, shortName: id, logo: null })), players: [], series: [] }) as unknown as Follows;
const ON = { on: true, off: [] };
const allow = async () => permission;

describe('signing up for push', async () => {
  const { pushFault, pushStore, pushWants, setPush, syncPush } = await import('../lib/push');
  const turn = (on: boolean, f = follow('A')) => setPush(on, f, ON, [], allow);
  const sync = (f: Follows) => syncPush(pushWants(pushStore.get().on, f, ON, []));

  beforeEach(() => {
    permission = 'granted';
    sub = null;
    made = 0;
    held = new Map();
    reply = () => 200;
    posts = [];
    room = 60;
    old = false;
    key = KEY;
    ready = Promise.resolve(registration);
    installing = null;
    loading = false;
    pushStore.set({ on: false, sent: null, at: 0, drop: [] });
  });

  it('on, a change, the same again, and off', async () => {
    await turn(true);
    assert.deepEqual([...held], [['e1', ['A']]]);
    await sync(follow('B', 'A'));
    await sync(follow('A', 'B'));
    assert.deepEqual([...held], [['e1', ['B', 'A']]]);
    assert.equal(posts.length, 2, 'only the order is new: nothing sent');
    await turn(false);
    assert.deepEqual([held.size, sub, pushStore.get()], [0, null, { on: false, sent: null, at: 0, drop: [] }]);
  });

  /** A press with the service worker not running yet, and a clock moved by hand. */
  function early(t: TestContext) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let start = () => {};
    ready = new Promise((resolve) => (start = () => resolve(registration)));
    let over = false;
    const pressed = turn(true).then(() => (over = true));
    const pass = async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        await new Promise(setImmediate);
        t.mock.timers.tick(1000);
      }
      await new Promise(setImmediate);
      return over;
    };
    return { start, pass, pressed };
  }

  it('waits out a slow first visit: the page still loading, then its service worker installing', async (t) => {
    loading = true;
    const { start, pass, pressed } = early(t);
    assert.equal(await pass(30), false);
    [loading, installing] = [false, {}];
    assert.equal(await pass(60), false);
    start();
    await pressed;
    assert.deepEqual([[...held], pushStore.get().on, pushFault()], [[['e1', ['A']]], true, null]);
  });

  it('says so ten seconds after an install that failed, and in the end of one that never finishes', async (t) => {
    installing = {};
    let { pass } = early(t);
    assert.equal(await pass(30), false);
    installing = null;
    assert.equal(await pass(8), false);
    assert.equal(await pass(3), true);
    assert.deepEqual([pushStore.get().on, pushFault(), posts], [false, 'failed', []]);
    t.mock.timers.reset();

    installing = {};
    ({ pass } = early(t));
    assert.equal(await pass(115), false);
    assert.equal(await pass(6), true);
    assert.deepEqual([pushStore.get().on, pushFault()], [false, 'failed']);
  });

  it('a newer turn ends the wait of the one before it', async (t) => {
    const { pass } = early(t);
    await pass(2);
    void sync(follow('A'));
    assert.equal(await pass(9), false);
    assert.equal(await pass(4), true, 'one wait, not two');
    assert.deepEqual([pushStore.get().on, pushFault()], [false, 'failed']);
  });

  it('a press stays busy through every change made during its wait, and goes back to Off', async (t) => {
    const { pass } = early(t);
    await pass(2);
    void sync(follow('A'));
    await pass(3);
    void sync(follow('A', 'B'));
    assert.equal(await pass(8), false);
    assert.equal(await pass(4), true);
    assert.deepEqual([pushStore.get().on, pushFault()], [false, 'failed']);
  });

  it('switching off does not wait for a service worker', async (t) => {
    installing = {};
    const { pass } = early(t);
    await pass(5);
    let off = false;
    void syncPush(null).then(() => (off = true));
    await pass(2);
    assert.deepEqual([off, posts], [true, []]);
  });

  it('a first sign-up whose reply is lost leaves nothing on either side', async () => {
    reply = (path) => (path === 'subscribe' ? 'lost-after' : 200);
    await turn(true);
    assert.deepEqual([held.size, sub, pushStore.get().on], [0, null, false]);
  });

  it('switching off with no network ends alerts here now and at the Worker later', async () => {
    await turn(true);
    reply = () => 'offline';
    await turn(false);
    assert.equal(sub, null);
    assert.deepEqual(pushStore.get().drop, ['e1']);
    assert.equal(await syncPush(null), false, 'to be tried again');
    reply = () => 200;
    assert.equal(await syncPush(null), true);
    assert.deepEqual([held.size, pushStore.get().drop], [0, []]);
  });

  it('a change the Worker cannot take now keeps what it took before', async () => {
    await turn(true);
    for (const status of [400, 429, 503]) {
      reply = () => status;
      assert.equal(await sync(follow('A', 'B')), false, String(status));
      assert.deepEqual(teamsOf(pushStore.get().sent?.wants), ['A']);
      assert.equal(sub?.endpoint, 'e1', 'the working address is kept');
    }
    reply = () => 200;
    assert.equal(await sync(follow('A', 'B')), true);
    assert.deepEqual([...held], [['e1', ['A', 'B']]]);
  });

  it('remembers what the Worker kept, and does not ask again for the rest', async () => {
    room = 1;
    await turn(true, follow('A', 'B'));
    assert.deepEqual([teamsOf(pushStore.get().sent?.asked), teamsOf(pushStore.get().sent?.wants)], [['A', 'B'], ['A']]);
    await sync(follow('A', 'B'));
    assert.equal(posts.length, 1);
  });

  it('an answer that cannot be read is taken as all kept', async () => {
    old = true;
    await turn(true, follow('A', 'B'));
    const all = ['start', 'wicket', 'result', 'team', 'fifty', 'hundred'];
    assert.deepEqual(pushStore.get().sent?.wants, { 't:A': all, 't:B': all });
  });

  it('a sign-up stored before the two were told apart is still good', async () => {
    await turn(true);
    const { on, at, drop, sent } = pushStore.get();
    store.set('pc.push', JSON.stringify({ on, at, drop, sent: { endpoint: sent!.endpoint, wants: sent!.wants } }));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    assert.deepEqual(pushStore.get().sent, sent);
    await sync(follow('A'));
    assert.equal(posts.length, 1);
  });

  it('a dead address is swapped once, and never remembered as accepted', async () => {
    await turn(true);
    let refused = 0;
    reply = (path) => (path === 'subscribe' && refused++ === 0 ? 410 : 200);
    assert.equal(await sync(follow('A', 'B')), true);
    assert.deepEqual([...held], [['e2', ['A', 'B']]]);

    refused = 0;
    reply = (path) => (path === 'subscribe' ? (refused++ === 0 ? 410 : 503) : 200);
    assert.equal(await sync(follow('A')), false);
    assert.equal(pushStore.get().sent, null, 'an open tab must raise its own alerts again');
  });

  it('says why a first try failed, with the page’s own sync running beside it', async () => {
    let was = false;
    const stop = pushStore.subscribe(() => {
      const { on } = pushStore.get();
      if (was && !on) void syncPush(null);
      was = on;
    });
    reply = (path) => (path === 'subscribe' ? 503 : 200);
    await turn(true);
    await syncPush(null);
    stop();
    assert.deepEqual([pushStore.get().on, pushFault()], [false, 'failed']);
  });

  it('a press overtaken by the page’s own sync still goes back to Off when that fails', async () => {
    pushStore.set((prev) => ({ ...prev, drop: ['old'] }));
    let free = () => {};
    const busy = new Promise<void>((resolve) => (free = resolve));
    reply = () => 503;
    const slow = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: { body: string }) => (await busy, slow(url, init as never))) as never;
    const first = syncPush(null);
    const pressed = turn(true);
    await new Promise((resolve) => setImmediate(resolve));
    void sync(follow('A'));
    free();
    await Promise.all([first, pressed]);
    globalThis.fetch = slow;
    assert.deepEqual([pushStore.get().on, pushFault()], [false, 'failed']);
  });

  it('an address the browser swapped by itself is forgotten at the Worker', async () => {
    await turn(true);
    sub = null;
    await sync(follow('A', 'B'));
    assert.deepEqual([...held.keys()], ['e2']);
    assert.deepEqual(pushStore.get().drop, []);
  });

  it('a tab left open across a new key takes the new one, and keeps a sign-up already made with it', async () => {
    await turn(true);
    key = Buffer.alloc(65, 5).toString('base64url');
    const bytes = new Uint8Array(65).fill(5);
    await manager.subscribe({ applicationServerKey: bytes });
    await sync(follow('A', 'B'));
    assert.deepEqual([...held.keys()], ['e2']);
    assert.equal(made, 2);
  });

  it('a page brought back by the Back button takes the switch as it is now', async () => {
    await turn(true);
    store.set('pc.push', JSON.stringify({ on: false, sent: null, at: 0, drop: [] }));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    assert.equal(pushStore.get().on, false);
  });

  it('a full Worker switches it off', async () => {
    reply = (path) => (path === 'subscribe' ? 409 : 200);
    await turn(true);
    assert.deepEqual([sub, pushStore.get().on, pushStore.get().sent], [null, false, null]);
  });

  it('saying no to the browser changes nothing; taking permission back ends it, giving it again resumes', async () => {
    permission = 'denied';
    await turn(true);
    assert.deepEqual([posts.length, pushStore.get().on], [0, false]);
    permission = 'granted';
    await turn(true);
    permission = 'denied';
    sub = null;
    await sync(follow('A'));
    assert.deepEqual([held.size, pushStore.get().sent, pushStore.get().on], [0, null, true]);
    permission = 'granted';
    await sync(follow('A'));
    assert.equal(held.size, 1);
  });

  it('several changes in a row send only the first and the last', async () => {
    await turn(true);
    posts = [];
    await Promise.all([sync(follow('A', 'B')), sync(follow('A', 'B', 'C')), sync(follow('A', 'B', 'C', 'D'))]);
    assert.deepEqual([...held], [['e1', ['A', 'B', 'C', 'D']]]);
    assert.ok(posts.length <= 2);
  });
});
