import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.CONNECTING;
  sent: unknown[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeSocket.last = this;
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  deliver(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const noop = () => undefined;

describe('live socket', () => {
  before(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    Object.assign(globalThis, {
      window: { addEventListener: noop },
      document: { addEventListener: noop, visibilityState: 'visible' },
      WebSocket: FakeSocket,
    });
  });
  after(() => mock.timers.reset());

  it('drops a topic back to polling on a stale frame, and picks it up on its next update', async () => {
    const { isTopicLive, onLiveChange, subscribeLive } = await import('../lib/live/socket');
    let changes = 0;
    const offChange = onLiveChange(() => changes++);
    const frames: string[] = [];
    const off = subscribeLive('card:A1', (frame) => frames.push(frame.type));
    const ws = FakeSocket.last!;
    ws.open();

    const update = (seq: number) => ({ type: 'card:update', topic: 'card:A1', epoch: 'e', seq, ts: 0, data: [] });
    ws.deliver(update(1));
    assert.equal(isTopicLive('card:A1'), true);

    const seen = changes;
    ws.deliver({ type: 'topic:stale', topic: 'card:A1', epoch: 'e', ts: 0 });
    assert.equal(isTopicLive('card:A1'), false);
    assert.ok(changes > seen);
    assert.deepEqual(frames, ['card:update']);

    ws.deliver(update(2));
    assert.equal(isTopicLive('card:A1'), true);
    assert.deepEqual(frames, ['card:update', 'card:update']);

    off();
    offChange();
    mock.timers.tick(60_000);
  });

  it('long-polls the hub while the socket hangs, and hands back once it opens', async () => {
    const { isTopicLive, subscribeLive } = await import('../lib/live/socket');
    const asked: URLSearchParams[] = [];
    let answer: (frames: object[]) => void = noop;
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => {
      asked.push(new URL(url, 'http://x').searchParams);
      return new Promise((resolve, reject) => {
        answer = (frames) => resolve(Response.json({ frames }));
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as typeof fetch;
    const turn = async () => {
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    };
    const update = (seq: number) => ({ type: 'card:update', topic: 'card:B2', epoch: 'e', seq, ts: 0, data: [] });
    const stale = { type: 'topic:stale', topic: 'card:B2', epoch: 'e', ts: 0 };

    const seqs: number[] = [];
    const off = subscribeLive('card:B2', (frame) => seqs.push(frame.seq));
    const ws = FakeSocket.last!;
    assert.equal(asked.length, 0);
    mock.timers.tick(3_000);
    assert.equal(asked[0].get('topics'), 'card:B2');

    answer([update(5)]);
    await turn();
    assert.equal(isTopicLive('card:B2'), true);
    mock.timers.tick(1_000);
    assert.equal(asked[1].get('topics'), 'card:B2@5');
    assert.equal(asked[1].get('epoch'), 'e');

    // A stale topic falls back, but is still asked for by seq: asking for it whole would never be held.
    answer([stale]);
    await turn();
    assert.equal(isTopicLive('card:B2'), false);
    mock.timers.tick(1_000);
    assert.equal(asked[2].get('topics'), 'card:B2@5');
    answer([update(6)]);
    await turn();
    assert.equal(isTopicLive('card:B2'), true);
    mock.timers.tick(1_000);
    assert.equal(asked.length, 4);

    // The hub restarts and can't serve the first topic: the next poll follows the new hub, so it can be held.
    const offList = subscribeLive('matches', noop);
    mock.timers.tick(0);
    answer([{ type: 'matches:snapshot', topic: 'matches', epoch: 'new', seq: 1, ts: 0, data: {} }]);
    await turn();
    assert.equal(isTopicLive('card:B2'), false);
    mock.timers.tick(1_000);
    assert.equal(asked.at(-1)!.get('epoch'), 'new');
    assert.equal(asked.at(-1)!.get('topics'), 'card:B2,matches@1');
    answer([{ ...update(7), epoch: 'new' }]);
    await turn();
    mock.timers.tick(1_000);
    const before = asked.length;

    // The socket takes over the card but never delivers the list.
    ws.open();
    await turn();
    assert.equal(isTopicLive('card:B2'), true);
    assert.equal(isTopicLive('matches'), true);
    ws.deliver({ ...update(8), epoch: 'new' });
    mock.timers.tick(5_000);
    assert.equal(isTopicLive('card:B2'), true);
    assert.equal(isTopicLive('matches'), false);
    offList();
    mock.timers.tick(20_000);
    assert.equal(asked.length, before);
    assert.deepEqual(seqs, [5, 6, 7, 8]);

    off();
    mock.timers.tick(60_000);
    globalThis.fetch = realFetch;
  });

  it('keeps asking for what waits in the background with the tab hidden, and only for that', async () => {
    const { subscribeLive } = await import('../lib/live/socket');
    const asked: Array<string | null> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => {
      asked.push(new URL(url, 'http://x').searchParams.get('topics'));
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    }) as typeof fetch;
    const page = document as unknown as { visibilityState: string };

    page.visibilityState = 'hidden';
    const offCard = subscribeLive('card:C3', noop);
    mock.timers.tick(3_000);
    assert.deepEqual(asked, [], 'nothing waits on a hidden tab');

    const offEvents = subscribeLive('events', noop, { background: true });
    mock.timers.tick(3_000);
    assert.deepEqual(asked, ['events']);

    offEvents();
    offCard();
    page.visibilityState = 'visible';
    globalThis.fetch = realFetch;
    mock.timers.tick(60_000);
  });
});
