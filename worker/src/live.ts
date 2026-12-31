// One Durable Object holds every browser's live socket and polls the upstream once per
// topic for all of them, sending each socket only what changed.
//   list         snapshot, then per-match diffs of the decoded match list (src/matches)
//   matches      the same of /matches/live as sent, for pages opened before `list` existed
//   events       what has just happened in any match (src/match/events), for readers' alerts
//   match:<key>  one match's card, newest balls and figures (src/match/view)
//   balls:<key>  the sixes, fours and batters' marks on its newest balls, for alerts
//   card:<key>, feed:<key>  the raw bodies, for pages opened before `match` existed
// A plain GET is the long poll for readers whose network blocks sockets: the same frames,
// held back until one of the topics it names moves past the seq it holds.
// Frames carry the hub's `epoch` and a `seq` that only rises; a diff also names
// the `prev` seq it follows, so a client can tell when one went missing.

import { DurableObject } from 'cloudflare:workers';
import { addressBucket } from './address';
import { EventBoard, feedEvents, type KeptEvents } from './match/events';
import { ViewDesk, type ViewReads } from './match/view';
import { decodeList, rowsOf } from './matches/decode';
import { nameRows, type ReadNames } from './matches/names';
import { BreakWatch, type KeptWatch } from './matches/notes';
import { PlayWatch, type KeptPlay } from './matches/play';
import {
  admit,
  isIdle,
  isListKind,
  MATCH_KINDS,
  MAX_MESSAGE_CHARS,
  MAX_POLLS,
  MAX_POLLS_PER_ADDRESS,
  MAX_SOCKETS,
  MAX_SOCKETS_PER_ADDRESS,
  MAX_TOPICS,
  parsePoll,
  parseTopic,
  POLL_HOLD_MS,
  POLL_LEASE_MS,
  POLL_SETTLE_MS,
  withinMessageRate,
  type Attachment,
  type Kind,
} from './hubRules';
import { matchRoute, readParams, type RouteDef } from './routes';
import { isMapping, type Mapping } from './names';
import { feedFromRows, type ApiFeedRow, type Match, type MatchEvent } from './shared';
import { SHAPES } from './shapes';
import { READ_DEADLINE_MS, readUpstreamJson } from './upstream';

const PROTOCOL = 1;
/** Where the Worker asks for the decoded list. Not reachable from outside: only `/live` is passed on. */
export const HUB_LIST_URL = 'https://hub/list';
/** The hourly check that an alarm is still set (src/index.ts). */
export const HUB_KICK_URL = 'https://hub/kick';
/** Asked over HTTP by readers with no live channel. */
export const HUB_EVENTS_URL = 'https://hub/events';
/** The reader's address on a long poll, set by the Worker (src/index.ts), never by the caller. */
export const POLL_ADDRESS_HEADER = 'x-hub-address';
// How long the hub trusts its copy of which matches exist before asking again.
const KNOWN_TTL_MS = 60_000;
const KNOWN_RETRY_MS = 5_000;

// A topic polls every 2s while it keeps changing, matching the old client poll,
// and slows once it has been quiet: a Test at stumps should not cost a request
// every two seconds all night.
const FAST_MS = 2_000;
const QUIET_MS = 10_000;
/** A topic due this soon is read with the run at hand. */
const EARLY_MS = 1_000;
const IDLE_MS = 30_000;
const MAX_RETRY_MS = 60_000;
const BREAKS_KEY = 'breaks';
const EVENTS_KEY = 'events';
const PLAY_KEY = 'play';
// Topics that need the same body share one upstream read this recent. Under FAST_MS, so a refresh is never handed the last one's.
const SHARED_READ_MS = 1_500;
// The free plan allows 50 subrequests an invocation; topics past this wait for the next alarm, oldest due first.
export const MAX_READS_PER_ALARM = 40;
// Workers open 6 connections at once per invocation, and a match topic reads two bodies together.
const REFRESH_WIDTH = 4;
// Consecutive failures before subscribers are told to poll the API themselves.
export const STALE_AFTER_FAILURES = 2;

interface TopicState {
  kind: Kind;
  key: string;
  seq: number;
  /** Last body as parsed JSON — the snapshot handed to a new subscriber. */
  body: unknown;
  /** list topics: each match's JSON by id. card/feed: the body's JSON. */
  hash: Map<string, string> | string | null;
  fetchedAt: number;
  due: number;
  unchanged: number;
  /** balls topics: the newest feed row read. Play goes on between two boundaries. */
  top: number;
  failures: number;
  refreshing: boolean;
  /** A `topic:stale` frame went out and no update has followed it yet. */
  stale: boolean;
  /** Long polls want this topic until then. */
  leasedUntil: number;
  /** The first body's seq. A long poll holding an older one needs the whole body. */
  floor: number;
  /** list topics: the seq each match last changed at, and was removed at. */
  changedAt: Map<string, number>;
  removedAt: Map<string, number>;
}

/** One read of the match list, as the upstream sent it. */
interface ListRead {
  body: unknown;
  at: number;
  decoded?: Promise<Record<string, Match>>;
}

interface Waiter {
  address: string;
  held: Map<string, number>;
  answer: () => void;
}

function newTopic(kind: Kind, key: string): TopicState {
  return {
    kind,
    key,
    seq: 0,
    body: null,
    hash: null,
    fetchedAt: 0,
    due: 0,
    unchanged: 0,
    top: 0,
    failures: 0,
    refreshing: false,
    stale: false,
    leasedUntil: 0,
    floor: 0,
    changedAt: new Map(),
    removedAt: new Map(),
  };
}

/** One route's body, shaped as the site is sent it. */
async function readRoute(path: string, query: Record<string, string>): Promise<unknown> {
  const route: RouteDef | null | undefined = matchRoute(path);
  if (!route) throw new Error(`No route ${path}`);
  const raw = await readUpstreamJson(route, readParams(route, new URLSearchParams(query)));
  return SHAPES[route.match]?.(raw) ?? raw;
}

const feedPage = async (query: Record<string, string>): Promise<ApiFeedRow[]> => {
  const rows = await readRoute('/match/commentary', query);
  if (!Array.isArray(rows)) throw new Error('not a feed page');
  return rows as ApiFeedRow[];
};

// Setting an alarm is billed as a row written, so only a run held up this long sets the next one early.
const SLOW_RUN_MS = 3_000;

// Every topic waits for the alarm's slowest read, so names that hang may not take the full deadline.
const NAMES_DEADLINE_MS = 4_000;

/** A match goes on with the list as it last was once a read of it has taken this long. */
const LIST_WAIT_MS = 1_500;

const readNames: ReadNames = async (keys) => {
  const body = await readUpstreamJson(matchRoute('/mapping')!, keys, NAMES_DEADLINE_MS);
  if (!isMapping(body)) throw new Error('not a names answer');
  return body as Partial<Mapping>;
};

function cadence(state: TopicState, inPlay: boolean): number {
  if (state.failures) return Math.min(FAST_MS * 2 ** state.failures, MAX_RETRY_MS);
  // The list, and the alerts read off it: it is what hurries a match's own topics, so it may not slow between two balls.
  if (state.unchanged < 15 || (inPlay && !state.key)) return FAST_MS;
  return state.unchanged < 60 ? QUIET_MS : IDLE_MS;
}

export class LiveHub extends DurableObject<unknown> {
  private readonly epoch = crypto.randomUUID();
  private readonly topics = new Map<string, TopicState>();
  private seq = 0;
  /** Match ids in the current list: the only keys a card or feed topic may name. */
  private known = new Set<string>();
  private knownAt = 0;
  private knownRead: Promise<void> | null = null;
  private listRead: ListRead | null = null;
  private listReading: Promise<ListRead> | null = null;
  private listAskedAt = 0;
  private listFailedAt = 0;
  /** Kept in storage too: between quiet looks the runtime may drop this object from memory. */
  private readonly breaks = new BreakWatch();
  private breaksRead: Promise<void> | null = null;
  private readonly board = new EventBoard();
  private boardRead: Promise<void> | null = null;
  private readonly desk = new ViewDesk();
  /** The card and newest feed page last read for each match, by route and key. */
  private readonly reads = new Map<string, { at: number; body: Promise<unknown> }>();
  private judged: { at: number; list: Record<string, Match> } | null = null;
  private readonly play = new PlayWatch();
  private playRead: Promise<void> | null = null;
  /** An alarm run is under way, and will set the next one as it ends. */
  private running = false;
  /** When the last run began. */
  private ranAt = 0;
  private readonly waiters = new Set<Waiter>();
  /** Topics that moved since the waiters were last answered. */
  private readonly moved = new Set<string>();
  private settling: ReturnType<typeof setTimeout> | null = null;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.url === HUB_LIST_URL) return this.answerList();
    if (request.url === HUB_EVENTS_URL) return this.answerEvents();
    if (request.url === HUB_KICK_URL) {
      await this.restart();
      return new Response(null, { status: 204 });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return this.poll(request);
    }
    const address = `ip:${addressBucket(request.headers.get('CF-Connecting-IP'))}`;
    if (this.full(address)) {
      this.dropIdle();
      if (this.full(address)) return new Response('Too many connections', { status: 503, headers: { 'Retry-After': '60' } });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [address]);
    server.serializeAttachment({ topics: [], at: Date.now() } satisfies Attachment);
    server.send(JSON.stringify({ type: 'hello', v: PROTOCOL, epoch: this.epoch, ts: Date.now() }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async answerList(): Promise<Response> {
    try {
      return Response.json(await this.decoded(await this.readList()));
    } catch {
      return Response.json({ error: 'Match list unavailable' }, { status: 502 });
    }
  }

  private async answerEvents(): Promise<Response> {
    try {
      return Response.json(await this.readEvents());
    } catch {
      return Response.json({ error: 'Events unavailable' }, { status: 502 });
    }
  }

  /** The upstream's list, one call at a time however many ask. */
  private readList(): Promise<ListRead> {
    if (this.listRead && Date.now() - this.listRead.at < SHARED_READ_MS) return Promise.resolve(this.listRead);
    this.listReading ??= (async () => {
      this.listAskedAt = Date.now();
      try {
        const read: ListRead = { body: await readRoute('/matches/live', {}), at: Date.now() };
        this.setKnown(read.body);
        this.listRead = read;
        return read;
      } catch (err) {
        this.listFailedAt = Date.now();
        throw err;
      } finally {
        this.listReading = null;
      }
    })();
    return this.listReading;
  }

  private decoded(read: ListRead): Promise<Record<string, Match>> {
    read.decoded ??= this.decode(read).catch((err) => {
      read.decoded = undefined;
      throw err;
    });
    return read.decoded;
  }

  private async decode({ body, at }: ListRead): Promise<Record<string, Match>> {
    const { rows, names } = await nameRows(rowsOf(body), readNames);
    // Storage failing (the day's allowance used up) costs the watch its memory, never the scores.
    this.breaksRead ??= this.ctx.storage.get<KeptWatch>(BREAKS_KEY).then((kept) => this.breaks.restore(kept)).catch(() => undefined);
    this.playRead ??= this.ctx.storage.get<KeptPlay>(PLAY_KEY).then((kept) => this.play.restore(kept)).catch(() => undefined);
    await Promise.all([this.breaksRead, this.playRead]);
    // Held up by its names while a later read went by: the watch would take the older scores for play.
    if (this.judged && at < this.judged.at) return this.judged.list;
    const matches = this.breaks.judge(decodeList(rows, names, at), at);
    const keep = this.breaks.toKeep();
    if (keep) void this.ctx.storage.put(BREAKS_KEY, keep).catch(() => undefined);
    this.judged = { at, list: Object.fromEntries(matches.map((m) => [m.id, m])) };
    this.play.look(matches, at);
    const still = this.play.toKeep(Date.now());
    if (still) void this.ctx.storage.put(PLAY_KEY, still).catch(() => undefined);
    return this.judged.list;
  }

  private async poll(request: Request): Promise<Response> {
    const asked = parsePoll(new URL(request.url).searchParams);
    if (!asked) return Response.json({ error: 'No valid topics' }, { status: 400 });
    const startedAt = Date.now();

    const address = request.headers.get(POLL_ADDRESS_HEADER) ?? 'unknown';
    const busy = () =>
      this.waiters.size >= MAX_POLLS || [...this.waiters].filter((w) => w.address === address).length >= MAX_POLLS_PER_ADDRESS;
    const refuse = () => Response.json({ error: 'Too many connections' }, { status: 503, headers: { 'Retry-After': '60' } });
    if (busy()) return refuse();

    if ([...asked.held.keys()].some((t) => parseTopic(t)?.key)) await this.readKnown();
    const topics = admit([...asked.held.keys()], new Set(), this.topics, (key) => this.mayFollow(key));
    const tracked = this.track(topics);
    // Before the await: an alarm run during it drops a topic nobody holds.
    const lease = Date.now() + POLL_LEASE_MS;
    for (const t of topics) this.topics.get(t)!.leasedUntil = lease;
    await tracked;

    const sameHub = asked.epoch === this.epoch;
    const held = new Map(topics.map((t) => [t, sameHub ? asked.held.get(t)! : 0]));
    const behind = topics.some((t) => held.get(t)! < this.topics.get(t)!.seq);
    if (!behind) {
      if (busy()) return refuse();
      await new Promise<void>((resolve) => {
        const waiter: Waiter = {
          address,
          held,
          answer: () => {
            clearTimeout(timer);
            this.waiters.delete(waiter);
            resolve();
          },
        };
        const timer = setTimeout(waiter.answer, Math.max(0, POLL_HOLD_MS - (Date.now() - startedAt)));
        this.waiters.add(waiter);
      });
    }
    return Response.json({ frames: this.framesSince(held) });
  }

  /** A match in the current list, or one that has left it while the hub still follows it. */
  private mayFollow(key: string): boolean {
    return this.known.has(key) || MATCH_KINDS.some((kind) => this.topics.has(`${kind}:${key}`));
  }

  private framesSince(held: Map<string, number>): Record<string, unknown>[] {
    const frames: Record<string, unknown>[] = [];
    for (const [topic, seq] of held) {
      const state = this.topics.get(topic);
      if (!state) continue;
      if (seq < state.seq) frames.push(this.frameSince(topic, state, seq));
      if (state.stale) frames.push(this.staleFrame(topic));
    }
    return frames;
  }

  /** One frame from `seq` to now, however many updates that spans. */
  private frameSince(topic: string, state: TopicState, seq: number): Record<string, unknown> {
    if (!isListKind(state.kind) || seq < state.floor) return this.snapshotOf(topic, state);
    const body = state.body as Record<string, unknown>;
    const changed: Record<string, unknown> = {};
    for (const [id, at] of state.changedAt) if (at > seq) changed[id] = body[id];
    const removed = [...state.removedAt].filter(([, at]) => at > seq).map(([id]) => id);
    return this.diffOf(topic, state, seq, changed, removed);
  }

  /** Answers the long polls waiting on `topic`, once the round's other changes have had time to land. */
  private wake(topic: string): void {
    if (!this.waiters.size) return;
    this.moved.add(topic);
    this.settling ??= setTimeout(() => {
      this.settling = null;
      const moved = [...this.moved];
      this.moved.clear();
      const news = (w: Waiter, t: string) => {
        const state = this.topics.get(t);
        return Boolean(state && w.held.has(t) && (state.stale || w.held.get(t)! < state.seq));
      };
      for (const w of [...this.waiters]) if (moved.some((t) => news(w, t))) w.answer();
    }, POLL_SETTLE_MS);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const counted = (ws.deserializeAttachment() as Attachment | null) ?? { topics: [] };
    const size = typeof raw === 'string' ? raw.length : raw.byteLength;
    const allowed = size <= MAX_MESSAGE_CHARS && withinMessageRate(counted, Date.now());
    ws.serializeAttachment(counted);
    if (!allowed) {
      ws.close(1008, 'Too many or too large messages');
      return;
    }

    let msg: { type?: unknown; topics?: unknown } | null;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (msg?.type !== 'subscribe' && msg?.type !== 'unsubscribe') return;
    const asked: unknown[] = Array.isArray(msg.topics) ? msg.topics : [];

    if (msg.type === 'subscribe' && asked.some((t) => parseTopic(t)?.key)) await this.readKnown();

    // Read again: another message on this socket may have been handled during the await.
    const attachment = (ws.deserializeAttachment() as Attachment | null) ?? { topics: [] };
    const current = new Set(attachment.topics);
    if (msg.type === 'unsubscribe') {
      for (const t of asked) if (typeof t === 'string') current.delete(t);
      ws.serializeAttachment({ ...attachment, topics: [...current] } satisfies Attachment);
      return;
    }

    const added = admit(asked, current, this.topics, (key) => this.mayFollow(key));
    for (const t of added) current.add(t);
    ws.serializeAttachment({ ...attachment, topics: [...current] } satisfies Attachment);

    for (const topic of added) {
      const state = this.topics.get(topic);
      if (state && state.body !== null) this.send(ws, this.snapshotOf(topic, state));
      if (state?.stale) this.send(ws, this.staleFrame(topic));
    }
    await this.track(added);
  }

  /** Starts refreshing the topics the hub isn't already, and makes sure the alarm is running. */
  private async track(topics: string[]): Promise<void> {
    let fetchNow = false;
    for (const topic of topics) {
      if (this.topics.has(topic)) continue;
      const { kind, key } = parseTopic(topic)!;
      this.topics.set(topic, newTopic(kind, key));
      fetchNow = true;
    }
    const soon = Date.now() + FAST_MS;
    const next = this.nextDue();
    // No sooner than something is due, or each reader coming back in a quiet spell costs a run that reads nothing.
    // Nor within FAST_MS of the last run: each is rows written, and a socket can swap topics many times a second.
    await this.armAlarm(fetchNow ? Math.max(Date.now(), this.ranAt + FAST_MS) : Number.isFinite(next) ? Math.max(soon, next) : soon);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 ? 1000 : code, 'bye');
    } catch {
      // Already closed.
    }
  }

  private wantedTopics(): Set<string> {
    const wanted = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      for (const t of (ws.deserializeAttachment() as Attachment | null)?.topics ?? []) wanted.add(t);
    }
    return wanted;
  }

  /** Storage refusing `setAlarm` for long enough ends the chain, and sockets already open never start it again. */
  private async restart(): Promise<void> {
    if (this.running || !this.wantedTopics().size) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current < Date.now() - 1_000) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    const wanted = this.wantedTopics();
    const now = Date.now();
    this.ranAt = now;
    for (const [topic, state] of this.topics) {
      if (wanted.has(topic) || state.leasedUntil > now) continue;
      this.topics.delete(topic);
      if (state.kind === 'match') this.desk.forget(state.key);
    }
    for (const [name, read] of this.reads) if (now - read.at >= SHARED_READ_MS) this.reads.delete(name);
    if (!wanted.size && !this.topics.size) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    for (const topic of wanted) {
      if (this.topics.has(topic)) continue;
      // Attachments outlive deploys; one written by an older topic format is skipped, not fatal.
      const parsed = parseTopic(topic);
      if (parsed && this.topics.size < MAX_TOPICS) this.topics.set(topic, newTopic(parsed.kind, parsed.key));
    }

    // Due a moment from now is due now: runs are FAST_MS apart, and a topic just missed would wait out another.
    for (const s of this.topics.values()) if (!s.failures && !s.refreshing && s.due <= now + EARLY_MS) s.due = Math.min(s.due, now);
    // Due together, so one upstream read serves both.
    const lists = [...this.topics.values()].filter((s) => !s.key);
    if (lists.some((s) => s.due <= now)) for (const s of lists) if (!s.failures) s.due = Math.min(s.due, now);
    const moving = new Set([...this.topics.values()].filter((s) => s.key && s.due <= now).map((s) => s.key));
    for (const s of this.topics.values()) if (moving.has(s.key) && !s.failures && s.due <= now + SHARED_READ_MS) s.due = Math.min(s.due, now);

    let budget = MAX_READS_PER_ALARM;
    const due = [...this.topics.entries()]
      .filter(([, s]) => s.due <= now && !s.refreshing)
      .sort(([, a], [, b]) => a.due - b.due)
      .filter(([, s]) => (budget -= this.costOf(s)) >= 0);
    for (const [, state] of due) {
      state.refreshing = true;
      state.due = now + READ_DEADLINE_MS;
    }
    this.running = true;
    const slow = setTimeout(() => void this.armNext().catch(() => undefined), SLOW_RUN_MS);
    let next = 0;
    const lane = async () => {
      while (next < due.length) {
        const [topic, state] = due[next++];
        await this.refresh(topic, state).finally(() => {
          state.refreshing = false;
        });
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(REFRESH_WIDTH, due.length) }, lane));
    } finally {
      clearTimeout(slow);
      this.running = false;
      await this.armNext();
    }
  }

  /** The most upstream reads one refresh can take. */
  private costOf({ kind, key }: TopicState): number {
    return kind === 'match' ? this.desk.cost(key, Date.now()) : 1;
  }

  /** Infinity with no topics. */
  private nextDue(): number {
    return Math.min(...[...this.topics.values()].map((s) => s.due));
  }

  private async armNext(): Promise<void> {
    const next = this.nextDue();
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(next, this.ranAt + FAST_MS, Date.now() + 1_000));
  }

  private full(address: string): boolean {
    return (
      this.ctx.getWebSockets().length >= MAX_SOCKETS || this.ctx.getWebSockets(address).length >= MAX_SOCKETS_PER_ADDRESS
    );
  }

  /** Closes the sockets that never subscribed, so a pile of them can't hold every slot. */
  private dropIdle(): void {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (!isIdle(ws.deserializeAttachment() as Attachment | null, now)) continue;
      try {
        ws.close(1008, 'Idle');
      } catch {
        // Already closed.
      }
    }
  }

  /** Refreshes `known` when it has aged out. A list topic keeps it fresh for free while it runs. */
  private readKnown(): Promise<void> {
    if (Date.now() - this.knownAt < KNOWN_TTL_MS) return Promise.resolve();
    this.knownRead ??= (async () => {
      try {
        await this.readList();
      } catch {
        // Keep the last list and look again shortly; meanwhile unknown keys are refused.
        this.knownAt = Date.now() - KNOWN_TTL_MS + KNOWN_RETRY_MS;
      } finally {
        this.knownRead = null;
      }
    })();
    return this.knownRead;
  }

  private setKnown(body: unknown): void {
    if (!body || typeof body !== 'object') return;
    this.known = new Set(Object.keys(body));
    this.knownAt = Date.now();
  }

  /**
   * A match that moved on one topic has moved on the others: one slowed by a quiet spell goes back
   * to the fast cadence, or the page shows a new score over an old ball.
   */
  private hurry(keys: Iterable<string>, except?: TopicState): void {
    for (const key of keys) {
      for (const kind of MATCH_KINDS) {
        const state = this.topics.get(`${kind}:${key}`);
        // A failing topic keeps its backoff.
        if (!state || state === except || state.failures) continue;
        state.unchanged = 0;
        if (!state.refreshing) state.due = Math.min(state.due, Date.now() + FAST_MS);
      }
    }
  }

  private async armAlarm(at: number): Promise<void> {
    // `getAlarm` answers null during a run, so everyone who joined in it would set one.
    if (this.running) return;
    const current = await this.ctx.storage.getAlarm();
    // An overdue one can be left over from an instance that died before it ran.
    if (current === null || current > at || current < Date.now() - 1_000) await this.ctx.storage.setAlarm(at);
  }

  private async bodyOf(state: TopicState): Promise<unknown> {
    const { kind, key } = state;
    switch (kind) {
      case 'matches':
        return (await this.readList()).body;
      case 'list':
        return this.decoded(await this.readList());
      case 'events':
        return this.readEvents();
      case 'card':
        return this.readCard(key);
      case 'feed':
        return this.readPage(key);
      case 'balls': {
        const [match, rows] = await Promise.all([this.matchOf(key), this.readPage(key)]);
        const top = Number(rows[0]?.id) || 0;
        if (top !== state.top) state.unchanged = 0;
        state.top = top;
        return match?.status === 'LIVE' ? feedEvents(match, rows) : [];
      }
      case 'match': {
        const now = Date.now();
        return this.desk.tail(key, await this.desk.view(key, await this.matchOf(key), null, this.viewReads, now), now);
      }
    }
  }

  private readonly viewReads: ViewReads = {
    card: (key) => this.readCard(key),
    page: (key, before) => (before === undefined ? this.readPage(key) : feedPage({ matchKey: key, lastDocId: String(before) })),
    targets: async (key, inning): Promise<MatchEvent[]> =>
      feedFromRows((await feedPage({ matchKey: key, lastDocId: '1', inning: String(inning) })).filter((r) => r.type === 'tc')).events,
    names: readNames,
  };

  private readonly readCard = (key: string) => this.shared(`card:${key}`, () => readRoute('/match/scorecard', { key }));
  private readonly readPage = (key: string) => this.shared(`feed:${key}`, () => feedPage({ matchKey: key }));

  /** One upstream read for the topics of a match that fall due together. */
  private shared<T>(name: string, read: () => Promise<T>): Promise<T> {
    const held = this.reads.get(name);
    if (held && Date.now() - held.at < SHARED_READ_MS) return held.body as Promise<T>;
    const body = read();
    const entry = { at: Date.now(), body };
    this.reads.set(name, entry);
    body.catch(() => {
      if (this.reads.get(name) === entry) this.reads.delete(name);
    });
    return body;
  }

  /** The match as last listed while the list is slow or can't be read, so its card isn't held up. */
  private async matchOf(key: string): Promise<Match | null> {
    const last = this.judged?.list;
    if (Date.now() - this.listFailedAt < SHARED_READ_MS) {
      if (!last) throw new Error('match list unavailable');
      return last[key] ?? null;
    }
    const reading = this.readList().then((read) => this.decoded(read));
    if (!last) return (await reading)[key] ?? null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Record<string, Match>>((resolve) => {
      timer = setTimeout(() => resolve(last), Math.max(0, this.listAskedAt + LIST_WAIT_MS - Date.now()));
    });
    const list = await Promise.race([reading.catch(() => last), late]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    return list[key] ?? null;
  }

  private async readEvents(): Promise<unknown> {
    const read = await this.readList();
    const list = await this.decoded(read);
    this.boardRead ??= this.ctx.storage.get<KeptEvents>(EVENTS_KEY).then((kept) => this.board.restore(kept)).catch(() => undefined);
    await this.boardRead;
    const events = this.board.look(list, read.at);
    const keep = this.board.toKeep();
    if (keep) void this.ctx.storage.put(EVENTS_KEY, keep).catch(() => undefined);
    return events;
  }

  private async refresh(topic: string, state: TopicState): Promise<void> {
    let body: unknown;
    try {
      body = await this.bodyOf(state);
    } catch (err) {
      if (!state.failures) console.warn('live: topic refresh failing', { topic, error: String(err) });
      state.failures += 1;
      state.due = Date.now() + cadence(state, this.play.inPlay(Date.now()));
      // Subscribers keep what they have, and go back to polling the API until the next update.
      if (state.failures >= STALE_AFTER_FAILURES && !state.stale) {
        state.stale = true;
        this.broadcast(topic, this.staleFrame(topic));
        this.wake(topic);
      }
      return;
    }

    if (state.failures) console.info('live: topic recovered', { topic, after: state.failures });
    state.failures = 0;
    state.fetchedAt = Date.now();
    // After a stale frame the body goes out again even if unchanged: it is what marks the topic live.
    const first = state.body === null || state.stale;
    state.stale = false;

    if (isListKind(state.kind)) {
      const entries = body && typeof body === 'object' ? Object.entries(body as Record<string, unknown>) : [];
      const next = new Map(entries.map(([id, m]) => [id, JSON.stringify(m)]));
      const prev = state.hash instanceof Map ? state.hash : new Map<string, string>();
      const changed: Record<string, unknown> = {};
      for (const [id, m] of entries) if (prev.get(id) !== next.get(id)) changed[id] = m;
      const removed = [...prev.keys()].filter((id) => !next.has(id));

      state.body = body;
      state.hash = next;
      if (first || Object.keys(changed).length || removed.length) {
        const prevSeq = state.seq;
        state.seq = ++this.seq;
        state.floor ||= state.seq;
        for (const id of Object.keys(changed)) {
          state.changedAt.set(id, state.seq);
          state.removedAt.delete(id);
        }
        for (const id of removed) {
          state.changedAt.delete(id);
          state.removedAt.set(id, state.seq);
        }
        this.broadcast(topic, first ? this.snapshotOf(topic, state) : this.diffOf(topic, state, prevSeq, changed, removed));
        this.wake(topic);
      }
      if (!first) this.hurry(Object.keys(changed));
      state.unchanged = first || Object.keys(changed).length || removed.length ? 0 : state.unchanged + 1;
    } else {
      const hash = JSON.stringify(body);
      const same = hash === state.hash;
      state.body = body;
      state.hash = hash;
      if (!same || first) {
        state.seq = ++this.seq;
        this.broadcast(topic, this.snapshotOf(topic, state));
        this.wake(topic);
        if (!first) this.hurry([state.key], state);
      }
      state.unchanged = same ? state.unchanged + 1 : 0;
    }

    state.due = Date.now() + cadence(state, this.play.inPlay(Date.now()));
  }

  private snapshotOf(topic: string, state: TopicState): Record<string, unknown> {
    const base = { topic, epoch: this.epoch, seq: state.seq, ts: state.fetchedAt };
    if (isListKind(state.kind)) return { type: 'matches:snapshot', ...base, data: state.body };
    return { type: `${state.kind}:update`, ...base, matchId: state.key, data: state.body };
  }

  private diffOf(
    topic: string,
    state: TopicState,
    prev: number,
    changed: Record<string, unknown>,
    removed: string[]
  ): Record<string, unknown> {
    return { type: 'matches:update', topic, epoch: this.epoch, seq: state.seq, prev, ts: state.fetchedAt, changed, removed };
  }

  private staleFrame(topic: string): Record<string, unknown> {
    return { type: 'topic:stale', topic, epoch: this.epoch, ts: Date.now() };
  }

  private broadcast(topic: string, message: Record<string, unknown>): void {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      const topics = (ws.deserializeAttachment() as Attachment | null)?.topics ?? [];
      if (topics.includes(topic)) this.send(ws, text);
    }
  }

  private send(ws: WebSocket, message: string | Record<string, unknown>): void {
    try {
      ws.send(typeof message === 'string' ? message : JSON.stringify(message));
    } catch {
      // The socket closed between the lookup and the send.
    }
  }
}
