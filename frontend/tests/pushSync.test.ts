import { beforeEach, describe, it } from 'node:test';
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
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { PushManager: class {}, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } }),
  Notification: class { static get permission() { return permission; } },
  fetch: async (url: string, init?: { body: string }) => {
    const path = url.split('/push/')[1];
    if (path === 'key') return Response.json({ key });
    const body = JSON.parse(init!.body) as { endpoint: string; teams: string[] };
    posts.push(`${path} ${body.endpoint}`);
    const r = reply(path);
    if (r === 'offline') throw new TypeError('network');
    if (r === 200 || r === 'lost-after') {
      if (path === 'subscribe') held.set(body.endpoint, body.teams);
      else held.delete(body.endpoint);
    }
    if (r === 'lost' || r === 'lost-after') throw new TypeError('network');
    return Response.json({}, { status: r });
  },
});
(window as unknown as { Notification: unknown }).Notification = Notification;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'Chrome', platform: 'Linux', maxTouchPoints: 0, serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration } },
});

const follow = (...ids: string[]) => ({ teams: ids.map((id) => ({ id, name: id, shortName: id, logo: null })), players: [], series: [] }) as unknown as Follows;
const ON = { on: true, off: [] };
const allow = async () => permission;

describe('signing up for push', async () => {
  const { pushFault, pushStore, pushWants, setPush, syncPush } = await import('../lib/push');
  const turn = (on: boolean, f = follow('A')) => setPush(on, f, ON, allow);
  const sync = (f: Follows) => syncPush(pushWants(pushStore.get().on, f, ON));

  beforeEach(() => {
    permission = 'granted';
    sub = null;
    made = 0;
    held = new Map();
    reply = () => 200;
    posts = [];
    key = KEY;
    pushStore.set({ on: false, sent: null, at: 0, drop: [] });
  });

  it('on, a change, the same again, and off', async () => {
    await turn(true);
    assert.deepEqual([...held], [['e1', ['A']]]);
    await sync(follow('B', 'A'));
    await sync(follow('A', 'B'));
    assert.deepEqual([...held], [['e1', ['A', 'B']]]);
    assert.equal(posts.length, 2, 'nothing new, nothing sent');
    await turn(false);
    assert.deepEqual([held.size, sub, pushStore.get()], [0, null, { on: false, sent: null, at: 0, drop: [] }]);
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
      assert.deepEqual(pushStore.get().sent?.wants.teams, ['A']);
      assert.equal(sub?.endpoint, 'e1', 'the working address is kept');
    }
    reply = () => 200;
    assert.equal(await sync(follow('A', 'B')), true);
    assert.deepEqual([...held], [['e1', ['A', 'B']]]);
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
