// Push alerts for readers who have the site closed. One Durable Object keeps each browser's push
// address with the moments it wants and where (any match, teams, series, matches, players), looks at
// the live list while one of those matches is on, and sends what changed. Between looks it sleeps, so nothing it needs next time may live
// in memory only.
//
// An alert is marked sent before it goes: a run cut short loses a few, never repeats them.

import { DurableObject } from 'cloudflare:workers';
import { addressCode } from '../address';
import { bounded, startOf, toMatchStatus, type RawMatch } from '../matches/decode';
import { matchRoute, readParams } from '../routes';
import { SHAPES } from '../shapes';
import { readUpstreamJson } from '../upstream';
import { cardRuns, detect, detectBatters, runsOf, wording, type MatchEvent, type MatchNames, type Seen } from './detect';
import { encrypt, parseVapid, Vapid, type PushTarget } from './encrypt';
import { accepted, BATTER, MOMENTS, readEndpoint, readSignUp, type Moment, type Renewal, type SignUp } from './rules';

export const MAX_SUBSCRIBERS = 1_000;
// The free plan allows 50 subrequests an invocation. A look spends up to 3 + CARDS_PER_LOOK.
const CALLS_PER_RUN = 50;
export const SENDS_PER_RUN = 40;
/** Scorecards read a look, for batters' 50s and 100s; the rest wait their turn. */
export const CARDS_PER_LOOK = 8;
const SEND_WIDTH = 6;
const SEND_TIMEOUT_MS = 10_000;
/** In a row, before an address the push service keeps refusing is dropped. */
const MAX_FAILURES = 10;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
// Rows written are an account-wide allowance the live hub needs too, and a change costs about six.
export const CHANGES_PER_DAY = 4_000;
export const CHANGES_PER_BROWSER = 40;
/** New sign-ups from one network a day. Loose: a mobile network can put thousands behind one address. */
export const JOINS_PER_ADDRESS = 100;
/** So one network can't use up the day's changes for everyone. */
export const CHANGES_PER_ADDRESS = 400;
export const PUSH_ADDRESS_HEADER = 'x-push-address';
const LIVE_MS = 30 * SECOND;
const MAX_SLEEP_MS = 30 * MINUTE;
const MAX_RETRY_MS = 10 * MINUTE;
/** Looks begin this long before a followed match is due. */
const EARLY_MS = 5 * MINUTE;
const NEXT_BATCH_MS = SECOND;
/** Rests before each further try at those a busy push service turned away, doubling. */
const BUSY_REST_MS = 30 * SECOND;
const MAX_BUSY_REST_MS = 10 * MINUTE;
const MAX_TRIES = 5;
const FIRED_KEPT_MS = 7 * DAY;

/** How long a push service holds an alert for a phone that is off, in seconds. */
const TTL_SECONDS: Record<Moment, number> = { start: 60 * 60, wicket: 10 * 60, result: 12 * 60 * 60, team: 30 * 60, fifty: 30 * 60, hundred: 30 * 60 };

const CONTACT = 'https://pulsecrease.vercel.app';
const WELCOME = { title: 'Alerts are on', body: 'You’ll hear from PulseCrease even when it’s closed.', href: '/my', tag: 'push:on' };

interface HubEnv {
  VAPID_KEY?: string;
}

/** The hub's place between runs, held as one row so a run costs one write. */
interface Run {
  lookAt: number;
  /** When the list was last read. */
  okAt: number;
  failures: number;
  /** The live scores' fingerprint, and when it last changed. */
  scores: string;
  movedAt: number;
  /**
   * By match: the runs its last scorecard showed, when one was last asked for, when one was last read
   * and when the match was last seen live.
   */
  cards: Record<string, CardState>;
}

const NEW_RUN: Run = { lookAt: 0, okAt: 0, failures: 0, scores: '', movedAt: 0, cards: {} };

interface CardState {
  runs: number;
  at: number;
  readAt?: number;
  liveAt?: number;
}

/** A finished match's card is still read this long, for a 50 or 100 that came with the winning runs. */
const FINISH_MS = 15 * MINUTE;

/** What anyone wants, as MOMENTS bits by "*", "t:…", "s:…", "m:…" and "p:…". */
type Wanted = Record<string, number>;

interface Subscriber extends PushTarget {
  id: number;
  failures: number;
}

/** What one network has had today. */
interface Tally {
  joins: number;
  changes: number;
}

type Sent = 'ok' | 'gone' | 'again' | 'refused';

/** Turned away by a busy push service: the sign-up, and which try comes next. */
type Waiting = [sub: number, pass: number];

/** Names by key: the list swaps its two sides once the batting order is known. */
interface HeldNames {
  teams: Record<string, string>;
  series: string;
}

type Row = Record<string, SqlStorageValue>;

function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export class PushHub extends DurableObject<HubEnv> {
  private readonly sql: SqlStorage;
  private readonly vapid: Vapid | null;
  /** Someone's wants changed while a look was under way, so the next comes soon. */
  private changed = false;
  /** Today's tallies by address code. Sign-ups refused by their push service are counted here only. */
  private tallies = { day: 0, by: new Map<string, Tally>() };

  constructor(ctx: DurableObjectState, env: HubEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    const keys = parseVapid(env.VAPID_KEY);
    this.vapid = keys && new Vapid(keys, CONTACT);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS subs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT,
        wants TEXT DEFAULT '{}', at INTEGER, failures INTEGER DEFAULT 0,
        day INTEGER DEFAULT 0, changes INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS matches (id TEXT PRIMARY KEY, seen TEXT, names TEXT);
      CREATE TABLE IF NOT EXISTS fired (key TEXT PRIMARY KEY, at INTEGER);
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT, moment TEXT, keys TEXT, topic TEXT, payload TEXT,
        at INTEGER, cursor INTEGER DEFAULT 0, waiting TEXT DEFAULT '[]', pass INTEGER DEFAULT 0,
        due INTEGER DEFAULT 0, rest INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS tallies (
        day INTEGER, code TEXT, joins INTEGER, changes INTEGER, PRIMARY KEY (day, code)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
    // Sign-ups stored before `wants` held followed keys and one set of moments, whose bits are the same.
    try {
      this.sql.exec('SELECT wants FROM subs LIMIT 0');
    } catch {
      // One statement after the column, so it can't stop part way.
      this.sql.exec(`ALTER TABLE subs ADD COLUMN wants TEXT DEFAULT '{}'`);
      this.sql.exec(`UPDATE subs SET wants = (SELECT json_group_object(value, subs.moments & 7) FROM json_each(subs.follows)) WHERE json_valid(follows)`);
    }
  }

  private rows(query: string, ...bindings: SqlStorageValue[]): Row[] {
    return this.sql.exec(query, ...bindings).toArray();
  }

  private count(): number {
    return Number(this.rows('SELECT COUNT(*) AS n FROM subs')[0].n);
  }

  private meta<T>(k: string): T | null {
    const row = this.rows('SELECT v FROM meta WHERE k = ?', k)[0];
    return row ? (JSON.parse(String(row.v)) as T) : null;
  }

  private setMeta(k: string, v: unknown): void {
    this.rows('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }

  private readRun(): Run {
    return { ...NEW_RUN, ...this.meta<Partial<Run>>('run') };
  }

  private writeRun(run: Run): void {
    this.setMeta('run', run);
  }

  /** Every sign-up's wants together. Kept, so a look doesn't read every sign-up. */
  private wanted(): Wanted {
    const held = this.meta<Wanted>('wanted');
    if (held && !Array.isArray(held)) return held;
    const all: Wanted = {};
    for (const row of this.rows('SELECT wants FROM subs')) {
      for (const [key, bits] of Object.entries(JSON.parse(String(row.wants)) as Wanted)) all[key] = (all[key] ?? 0) | bits;
    }
    this.setMeta('wanted', all);
    return all;
  }

  private wantsChanged(): void {
    this.rows('DELETE FROM meta WHERE k = ?', 'wanted');
  }

  // ---------------------------------------------------------------- Sign-ups

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/kick' || pathname === '/tidy') {
      this.forgetTallies();
      if (pathname === '/kick') await this.wake(false);
      return new Response(null, { status: 204 });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (pathname === '/unsubscribe') {
      const endpoint = readEndpoint(body?.endpoint);
      if (!endpoint) return Response.json({ error: 'Bad request' }, { status: 400 });
      const row = this.rows('SELECT id FROM subs WHERE endpoint = ?', endpoint)[0];
      if (row) this.drop(Number(row.id), endpoint);
      return new Response(null, { status: 204 });
    }
    const asked = readSignUp(body);
    if (!asked) return Response.json({ error: 'Bad request' }, { status: 400 });
    const address = request.headers.get(PUSH_ADDRESS_HEADER) ?? '';
    return 'replaces' in asked ? this.renew(asked, address) : this.signUp(asked, address);
  }

  private async signUp(asked: SignUp, address: string): Promise<Response> {
    const { endpoint, p256dh, auth } = asked;
    const wants = JSON.stringify(asked.wants);
    const known = () => this.rows('SELECT * FROM subs WHERE endpoint = ?', endpoint)[0];

    // Nothing left to send. What was held before must not go on being sent.
    if (!Object.keys(asked.wants).length) {
      const held = known();
      if (held) this.drop(Number(held.id), endpoint);
      return Response.json(accepted(asked));
    }

    const day = today();
    const code = await addressCode(address, day, this.env.VAPID_KEY ?? '');
    const tally = this.tallyOf(day, code);

    if (!known()) {
      if (this.count() >= MAX_SUBSCRIBERS) return Response.json({ error: 'Alerts are full' }, { status: 409 });
      if (this.changesToday() >= CHANGES_PER_DAY) return Response.json({ error: 'Try again' }, { status: 503 });
      // Asked before the first alert goes out, which must not be followed by a refusal.
      if (tally.changes >= CHANGES_PER_ADDRESS) return Response.json({ error: 'Too many changes' }, { status: 429 });
      if (tally.joins >= JOINS_PER_ADDRESS) return Response.json({ error: 'Too many sign-ups' }, { status: 429 });
      tally.joins++;
      // The first alert doubles as the check that a real browser is behind the address.
      const { sent } = await this.send({ endpoint, p256dh, auth }, JSON.stringify(WELCOME), 10 * 60, 'on');
      if (sent === 'again') return Response.json({ error: 'Try again' }, { status: 503 });
      if (sent !== 'ok') return Response.json({ error: 'Address refused' }, { status: 410 });
      if (this.count() >= MAX_SUBSCRIBERS) return Response.json({ error: 'Alerts are full' }, { status: 409 });
    }

    // Read again: the same browser may have signed up twice during the send.
    const row = known();
    if (row && row.p256dh === p256dh && row.auth === auth && row.wants === wants) {
      return Response.json(accepted(asked));
    }
    const refused = this.overused(row);
    if (refused) return refused;
    if (tally.changes >= CHANGES_PER_ADDRESS) return Response.json({ error: 'Too many changes' }, { status: 429 });
    const spent = this.spend();
    if (spent) return spent;
    this.countChange(day, code, tally);
    if (row) {
      this.rows('UPDATE subs SET p256dh = ?, auth = ?, wants = ?, failures = 0, day = ?, changes = ? WHERE id = ?', p256dh, auth, wants, ...changesOn(row), Number(row.id));
    } else {
      this.rows('INSERT INTO subs (endpoint, p256dh, auth, wants, at) VALUES (?, ?, ?, ?, ?)', endpoint, p256dh, auth, wants, Date.now());
      console.info('push: signed up', { total: this.count() });
    }
    if (row?.wants !== wants) this.wantsChanged();
    await this.wake(row?.wants !== wants);
    return Response.json(accepted(asked));
  }

  private changesToday(): number {
    const held = this.meta<{ day: number; n: number }>('changes');
    return held?.day === today() ? held.n : 0;
  }

  /** The privacy page promises these go the next day. */
  private forgetTallies(): void {
    this.rows('DELETE FROM tallies WHERE day < ?', today());
  }

  /** One object per address, so sign-ups under way together count against each other. */
  private tallyOf(day: number, code: string): Tally {
    if (this.tallies.day !== day) {
      this.forgetTallies();
      this.tallies = { day, by: new Map() };
    }
    let tally = this.tallies.by.get(code);
    if (!tally) {
      const row = this.rows('SELECT joins, changes FROM tallies WHERE day = ? AND code = ?', day, code)[0];
      tally = { joins: Number(row?.joins ?? 0), changes: Number(row?.changes ?? 0) };
      this.tallies.by.set(code, tally);
    }
    return tally;
  }

  private countChange(day: number, code: string, tally: Tally): void {
    tally.changes++;
    this.rows('INSERT INTO tallies (day, code, joins, changes) VALUES (?, ?, ?, ?) ON CONFLICT(day, code) DO UPDATE SET joins = excluded.joins, changes = excluded.changes', day, code, tally.joins, tally.changes);
  }

  private overused(row: Row | undefined): Response | null {
    const over = row && changesOn(row)[1] > CHANGES_PER_BROWSER;
    return over ? Response.json({ error: 'Too many changes' }, { status: 429 }) : null;
  }

  /** Counts one change against the day's allowance, or answers for why it can't be made. */
  private spend(): Response | null {
    const n = this.changesToday() + 1;
    if (n > CHANGES_PER_DAY) return Response.json({ error: 'Try again' }, { status: 503 });
    if (n === CHANGES_PER_DAY) console.warn('push: no more sign-up changes today');
    this.setMeta('changes', { day: today(), n });
    return null;
  }

  private async renew({ endpoint, p256dh, auth, replaces }: Renewal, address: string): Promise<Response> {
    const held = () => this.rows('SELECT * FROM subs WHERE endpoint = ?', replaces)[0];
    const day = today();
    const code = await addressCode(address, day, this.env.VAPID_KEY ?? '');
    const tally = this.tallyOf(day, code);
    // Not against everyone's allowance: nothing tries again for a browser refused here.
    const refusal = (row: Row | undefined) =>
      row
        ? (this.overused(row) ?? (tally.changes >= CHANGES_PER_ADDRESS ? Response.json({ error: 'Too many changes' }, { status: 429 }) : null))
        : Response.json({ error: 'Not found' }, { status: 404 });
    const early = refusal(held());
    if (early) return early;
    // Asked as at a sign-up: moved to a made-up address, a place would be taken for good and the old one free to sign up again.
    if (endpoint !== replaces) {
      const { sent } = await this.send({ endpoint, p256dh, auth }, JSON.stringify(WELCOME), 10 * 60, 'on');
      if (sent === 'again') return Response.json({ error: 'Try again' }, { status: 503 });
      if (sent !== 'ok') return Response.json({ error: 'Address refused' }, { status: 410 });
    }
    // Read again: it may have been dropped or moved during the send.
    const row = held();
    const late = refusal(row);
    if (late || !row) return late!;
    this.countChange(day, code, tally);
    const other = this.rows('SELECT id FROM subs WHERE endpoint = ? AND id != ?', endpoint, Number(row.id))[0];
    if (other) this.drop(Number(other.id), endpoint);
    this.rows('UPDATE subs SET endpoint = ?, p256dh = ?, auth = ?, failures = 0, day = ?, changes = ? WHERE id = ?', endpoint, p256dh, auth, ...changesOn(row), Number(row.id));
    return new Response(null, { status: 204 });
  }

  /** The address too: a browser may have swapped it while a send to the old one was under way. */
  private drop(id: number, endpoint: string): void {
    this.rows('DELETE FROM subs WHERE id = ? AND endpoint = ?', id, endpoint);
    this.wantsChanged();
  }

  /** Makes sure a run is coming: soon when the wants changed, else only if none is set. */
  private async wake(changed: boolean): Promise<void> {
    if (!this.count()) return;
    const now = Date.now();
    let soon = now + SECOND;
    if (changed) {
      this.changed = true;
      const run = this.readRun();
      // No sooner than looks come anyway, so sign-ups can't be used to flood the upstream.
      if (!run.failures) soon = Math.max(soon, run.okAt + LIVE_MS);
      if (!run.failures && run.lookAt > soon) this.writeRun({ ...run, lookAt: soon });
    }
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at < now - MINUTE || (changed && at > soon)) await this.ctx.storage.setAlarm(soon);
  }

  // ---------------------------------------------------------------- Runs

  // Never throws: a thrown alarm is retried within seconds, which would repeat its calls.
  async alarm(): Promise<void> {
    this.changed = false;
    try {
      const calls = this.count() && this.readRun().lookAt <= Date.now() ? await this.look(Date.now()) : 0;
      await this.deliver(Math.min(SENDS_PER_RUN, CALLS_PER_RUN - calls));
    } catch (err) {
      console.warn('push: run failed', String(err));
      await this.restAfterFailure();
      return;
    }
    const next = this.nextRun(Date.now());
    if (next !== null) await this.ctx.storage.setAlarm(next).catch(() => undefined);
  }

  /** Storage may be what failed (the day's writes used up), so this has to cope without it. */
  private async restAfterFailure(): Promise<void> {
    const at = Date.now() + MAX_RETRY_MS;
    try {
      this.writeRun({ ...this.readRun(), lookAt: at });
    } catch {
      // The alarm below still waits.
    }
    await this.ctx.storage.setAlarm(at).catch(() => undefined);
  }

  private nextRun(now: number): number | null {
    if (!this.count()) return null;
    const due = this.rows('SELECT MIN(due) AS due FROM outbox')[0]?.due;
    const { lookAt } = this.readRun();
    return Math.max(now + NEXT_BATCH_MS, typeof due === 'number' ? Math.min(due, lookAt) : lookAt);
  }

  /** Reads the live list, and the scorecards batters' milestones need, and queues what changed. Answers the calls made. */
  private async look(now: number): Promise<number> {
    const run = this.readRun();
    let calls = 1;
    let list: Array<[string, RawMatch]>;
    try {
      list = readList(await readShaped('/matches/live', new URLSearchParams()));
      if (!list.length) throw new Error('an empty list');
    } catch (err) {
      const failures = run.failures + 1;
      if (failures === 1) console.warn('push: live list failing', String(err));
      this.writeRun({ ...run, failures, lookAt: now + Math.min(LIVE_MS * 2 ** (failures - 1), MAX_RETRY_MS) });
      return calls;
    }

    const wanted = this.wanted();
    // A player can turn up in any match.
    const players = Object.keys(wanted).some((k) => k.startsWith('p:'));
    const held = new Map(this.rows('SELECT id, seen, names FROM matches').map((r) => [String(r.id), r]));
    // Live, or just finished with a card that hasn't caught up: a 50 or 100 can come with the winning runs.
    const playing = (id: string, m: RawMatch) => {
      const status = toMatchStatus(m);
      const card = run.cards[id];
      return status === 'LIVE' || (status === 'COMPLETED' && Boolean(card?.liveAt && now - card.liveAt < FINISH_MS && card.runs !== runsOf(m)));
    };
    const covered = list.filter(([id, m]) => bitsFor(wanted, id, m) || (players && playing(id, m)));
    const names = await this.namesFor(covered, held);
    if (names.asked) calls++;
    const gap = now - run.okAt;

    // Read when the runs have moved past what the last card showed, those asked for longest ago first.
    const cards = Object.fromEntries(Object.entries(run.cards).filter(([id]) => covered.some(([c]) => c === id)));
    const due = covered
      .filter(([id, m]) => playing(id, m) && (players || bitsFor(wanted, id, m) & BATTER) && cards[id]?.runs !== runsOf(m))
      .sort(([a], [b]) => (cards[a]?.at ?? 0) - (cards[b]?.at ?? 0))
      .slice(0, CARDS_PER_LOOK);
    calls += due.length;
    const read = new Map<string, { found: ReturnType<typeof detectBatters>; runs: number }>();
    await Promise.all(
      due.map(async ([id, m]) => {
        // Asked for, whatever the answer: one that keeps failing goes to the back.
        cards[id] = { ...cards[id], runs: cards[id]?.runs ?? -1, at: now };
        try {
          const card = await readShaped('/match/scorecard', new URLSearchParams({ key: id }));
          const row = held.get(id);
          // Since this match's last card, not the last look: after a gap the batters are learned, not news.
          const since = now - (cards[id].readAt ?? 0);
          const found = detectBatters(id, card, row ? (JSON.parse(String(row.seen)) as Seen) : { status: 'LIVE', wickets: [] }, since);
          found.events = found.events.filter((e) => audienceBits(wanted, id, m, e) & MOMENTS[e.moment]);
          // Only a card behind the list is read again; one that counts differently (a super over) is not.
          const shown = cardRuns(card);
          read.set(id, { found, runs: shown !== null && shown < runsOf(m) ? shown : runsOf(m) });
        } catch (err) {
          console.warn('push: scorecard failing', { id, err: String(err) });
        }
      })
    );
    const batters = new Set([...read.values()].flatMap(({ found }) => found.events.map((e) => e.batter!.key)));
    // Null when the lookup failed: worth another try. A batter it doesn't know goes unnamed.
    const called = batters.size ? await playerNames([...batters]) : new Map<string, string>();
    if (batters.size) calls++;

    // A finish waiting for its result line, or news waiting for its names.
    let lookSoon = false;
    for (const [id, m] of covered) {
      const row = held.get(id);
      const was = row ? (JSON.parse(String(row.seen)) as Seen) : null;
      let found: ReturnType<typeof detect>;
      try {
        found = detect(id, m, was, now, gap);
      } catch (err) {
        // One odd match must not cost the others their alerts.
        console.warn('push: match unreadable', { id, err: String(err) });
        continue;
      }
      let { seen, events } = found;
      if (seen.overAt) lookSoon = true;
      // Read only once its batters have names; until then it is read again next time.
      const card = read.get(id)?.found;
      const carded = Boolean(card && called);
      if (card && carded) {
        seen = { ...seen, batters: card.seen.batters };
        events = [...events, ...card.events];
      } else if (card) lookSoon = true;
      events = events.filter((e) => audienceBits(wanted, id, m, e) & MOMENTS[e.moment]);

      const kept = names.found.get(id);
      const named = kept && namesOf(m, kept);
      // With no names to print, the match is left as it was and read again next time.
      if (events.length && !named) {
        lookSoon = true;
        continue;
      }
      if (card && carded) cards[id] = { ...cards[id], runs: read.get(id)!.runs, readAt: now };
      if (cards[id] && toMatchStatus(m) === 'LIVE') cards[id].liveAt = now;
      const next = JSON.stringify(seen);
      const label = kept ? JSON.stringify(kept) : null;
      if (!row || row.seen !== next || (row.names ?? null) !== label) {
        this.rows('INSERT INTO matches (id, seen, names) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET seen = excluded.seen, names = excluded.names', id, next, label);
      }
      for (const event of events) {
        if (this.rows('SELECT 1 FROM fired WHERE key = ?', event.key).length) continue;
        this.rows('INSERT INTO fired (key, at) VALUES (?, ?)', event.key, now);
        const who = event.batter ? (called?.get(event.batter.key) ?? '') : '';
        const payload = { ...wording(event, m, named!, who), href: `/matches/${id}`, tag: event.key };
        // A late retry of older news must not land on top of this. Up to 32 characters.
        const topic = [event.moment, id, event.batter?.key].filter(Boolean).join('-').slice(0, 32);
        this.rows('DELETE FROM outbox WHERE topic = ? AND pass > 0', topic);
        this.rows('INSERT INTO outbox (moment, keys, topic, payload, at) VALUES (?, ?, ?, ?, ?)', event.moment, JSON.stringify(eventKeys(id, m, event)), topic, JSON.stringify(payload), now);
      }
    }

    const listed = new Set(covered.map(([id]) => id));
    const left = [...held.keys()].filter((id) => !listed.has(id));
    for (const id of left) this.rows('DELETE FROM matches WHERE id = ?', id);
    if (left.length) this.rows('DELETE FROM fired WHERE at < ?', now - FIRED_KEPT_MS);

    const live = covered.filter(([, m]) => toMatchStatus(m) === 'LIVE').map(([, m]) => m);
    const scores = fingerprint(JSON.stringify(live));
    const movedAt = scores === run.scores ? run.movedAt : now;
    const wait = pace(covered.map(([, m]) => m), now, now - movedAt);
    const lookAt = now + (this.changed || lookSoon ? Math.min(wait, LIVE_MS) : wait);
    this.writeRun({ lookAt, okAt: now, failures: 0, scores, movedAt, cards });
    return calls;
  }

  /** Short names for each match, asked for once a side and then kept with the match. */
  private async namesFor(covered: Array<[string, RawMatch]>, held: Map<string, Row>): Promise<{ found: Map<string, HeldNames>; asked: boolean }> {
    const out = new Map<string, HeldNames>();
    const missing: Array<[string, RawMatch]> = [];
    for (const [id, m] of covered) {
      const names = held.get(id)?.names;
      const kept = typeof names === 'string' ? (JSON.parse(names) as HeldNames) : null;
      if (kept) out.set(id, kept);
      if (!kept || !namesOf(m, kept)) missing.push([id, m]);
    }
    if (!missing.length) return { found: out, asked: false };

    const keys = (pick: (m: RawMatch) => Array<string | undefined>) =>
      [...new Set(missing.flatMap(([, m]) => pick(m)).filter((k): k is string => Boolean(k)))].slice(0, 200).join(',');
    try {
      const search = new URLSearchParams({ t: keys((m) => [m.team1Key, m.team2Key]), s: keys((m) => [m.seriesKey]) });
      const body = (await readShaped('/mapping', search)) as Record<string, Array<{ key: string; name?: string; shortName?: string }>>;
      const teams = new Map((body.teams ?? []).map((t) => [t.key, t.shortName || t.name]));
      const series = new Map((body.series ?? []).map((s) => [s.key, s.name]));
      for (const [id, m] of missing) {
        const [one, two] = [m.team1Key ?? '', m.team2Key ?? ''];
        const [team1, team2] = [teams.get(one), teams.get(two)];
        if (team1 && team2) out.set(id, { teams: { [one]: team1, [two]: team2 }, series: series.get(m.seriesKey ?? '') ?? '' });
      }
    } catch (err) {
      console.warn('push: names failing', String(err));
    }
    return { found: out, asked: true };
  }

  // ---------------------------------------------------------------- Sending

  private async deliver(budget: number): Promise<void> {
    while (budget > 0) {
      const now = Date.now();
      const alert = this.rows('SELECT * FROM outbox WHERE due <= ? ORDER BY id LIMIT 1', now)[0];
      if (!alert) return;
      const id = Number(alert.id);
      const moment = String(alert.moment) as Moment;
      const ttl = TTL_SECONDS[moment] - Math.floor((now - Number(alert.at)) / 1000);
      if (ttl <= 0) {
        this.rows('DELETE FROM outbox WHERE id = ?', id);
        continue;
      }

      const pass = Number(alert.pass);
      const waiting = JSON.parse(String(alert.waiting)) as Waiting[];
      const batch = pass ? this.turnedAway(waiting, pass, budget) : this.audience(alert, moment, budget);
      if (!batch.length) {
        // This pass is over. Those a busy push service turned away get another after a rest.
        const newer = this.rows('SELECT 1 FROM outbox WHERE topic = ? AND id > ? LIMIT 1', String(alert.topic), id).length;
        if (!waiting.length || newer) this.rows('DELETE FROM outbox WHERE id = ?', id);
        else {
          const rest = Math.min(Math.max(BUSY_REST_MS * 2 ** pass, Number(alert.rest)), MAX_BUSY_REST_MS);
          this.rows('UPDATE outbox SET pass = ?, due = ?, rest = 0, waiting = ? WHERE id = ?', pass + 1, now + rest, JSON.stringify(waiting), id);
        }
        continue;
      }
      // Marked before sending.
      if (pass) this.rows('UPDATE outbox SET waiting = ? WHERE id = ?', JSON.stringify(waiting), id);
      else this.rows('UPDATE outbox SET cursor = ? WHERE id = ?', batch[batch.length - 1].id, id);
      budget -= batch.length;

      let rest = Number(alert.rest);
      let again = 0;
      let next = 0;
      const lane = async () => {
        while (next < batch.length) {
          const sub = batch[next++];
          const { sent, restMs } = await this.send(sub, String(alert.payload), ttl, String(alert.topic));
          this.settle(sub, sent);
          if (sent !== 'again' || pass + 1 >= MAX_TRIES) continue;
          waiting.push([sub.id, pass + 1]);
          rest = Math.max(rest, restMs);
          again++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(SEND_WIDTH, batch.length) }, lane));
      if (again) this.rows('UPDATE outbox SET waiting = ?, rest = ? WHERE id = ?', JSON.stringify(waiting), rest, id);
    }
  }

  /** The next of those an alert is for. */
  private audience(alert: Row, moment: Moment, limit: number): Subscriber[] {
    // Keys are "*", or a letter, a colon, letters and digits: quoted, a path can only name that key.
    const keys = (JSON.parse(String(alert.keys)) as string[]).filter((k) => k === '*' || /^[tsmp]:[A-Za-z0-9]{1,12}$/.test(k));
    if (!keys.length) return [];
    return this.rows(
      `SELECT id, endpoint, p256dh, auth, failures FROM subs
       WHERE id > ? AND at <= ? AND (${keys.map(() => '(COALESCE(json_extract(wants, ?), 0) & ?) != 0').join(' OR ')})
       ORDER BY id LIMIT ?`,
      Number(alert.cursor), Number(alert.at), ...keys.flatMap((k) => [`$."${k}"`, MOMENTS[moment]]), limit
    ) as unknown as Subscriber[];
  }

  /** Takes the next of `pass` off the front of `waiting`, which is in pass order. */
  private turnedAway(waiting: Waiting[], pass: number, limit: number): Subscriber[] {
    const out: Subscriber[] = [];
    while (out.length < limit && waiting.length && waiting[0][1] <= pass) {
      const [sub] = waiting.shift()!;
      out.push(...(this.rows('SELECT id, endpoint, p256dh, auth, failures FROM subs WHERE id = ?', sub) as unknown as Subscriber[]));
    }
    return out;
  }

  private settle(sub: Subscriber, sent: Sent): void {
    if (sent === 'gone' || (sent === 'refused' && sub.failures + 1 >= MAX_FAILURES)) this.drop(sub.id, sub.endpoint);
    else if (sent === 'refused') this.rows('UPDATE subs SET failures = failures + 1 WHERE id = ? AND endpoint = ?', sub.id, sub.endpoint);
    else if (sent === 'ok' && sub.failures) this.rows('UPDATE subs SET failures = 0 WHERE id = ?', sub.id);
  }

  private async send(target: PushTarget, payload: string, ttl: number, topic: string): Promise<{ sent: Sent; restMs: number }> {
    const as = (sent: Sent, restMs = 0) => ({ sent, restMs });
    if (!this.vapid) return as('again');
    let body: Uint8Array;
    try {
      body = await encrypt(target, payload);
    } catch {
      // Keys no message can be sealed with.
      return as('gone');
    }
    // Not AbortSignal.timeout: its timer runs on after the answer, and a waiting timer keeps the object awake.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await fetch(target.endpoint, {
        method: 'POST',
        headers: {
          Authorization: await this.vapid.authorization(target.endpoint),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(ttl),
          // Phones asleep hold back anything less than high.
          Urgency: 'high',
          // A newer alert of the same kind for the match replaces one still waiting for the phone.
          Topic: topic,
        },
        body,
        redirect: 'manual',
        signal: stop.signal,
      });
      await res.body?.cancel();
      if (res.ok) return as('ok');
      if (res.status === 404 || res.status === 410) return as('gone');
      if (res.status === 429 || res.status >= 500) return as('again', (Number(res.headers.get('Retry-After')) || 0) * SECOND);
      console.warn('push: refused', { service: new URL(target.endpoint).hostname, status: res.status });
      return as('refused');
    } catch {
      return as('again');
    } finally {
      clearTimeout(timer);
    }
  }
}

const today = (): number => Math.floor(Date.now() / DAY);

/** A sign-up's `day` and `changes` once this change is made. */
const changesOn = (row: Row): [number, number] => [today(), row.day === today() ? Number(row.changes) + 1 : 1];

/** The list's own keys may carry a "^" that /mapping and the site's follows don't. */
const bare = (key: unknown): string => (typeof key === 'string' ? key.replace(/^\^/, '') : '');

function readList(body: unknown): Array<[string, RawMatch]> {
  if (typeof body !== 'object' || body === null) return [];
  return Object.entries(body as Record<string, RawMatch | null>).flatMap(([id, m]): Array<[string, RawMatch]> =>
    m && typeof m === 'object' ? [[id, { ...bounded(m), team1Key: bare(m.team1Key), team2Key: bare(m.team2Key), seriesKey: bare(m.seriesKey) }]] : []
  );
}

function namesOf(m: RawMatch, held: HeldNames): MatchNames | null {
  const [team1, team2] = [held.teams[m.team1Key ?? ''], held.teams[m.team2Key ?? '']];
  return team1 && team2 ? { team1, team2, series: held.series } : null;
}

/** The keys a match can be wanted under. */
// Only keys a sign-up can hold: anything else would also break the JSON path the audience is found by.
const WANTABLE = /^[A-Za-z0-9]{1,12}$/;
const keyed = (prefix: string, key: string | undefined) => (key && WANTABLE.test(key) ? [`${prefix}:${key}`] : []);
const keysFor = (id: string, m: RawMatch): string[] => ['*', ...keyed('t', m.team1Key), ...keyed('t', m.team2Key), ...keyed('s', m.seriesKey), ...keyed('m', id)];

/** And a batter's milestone under the batter too. */
const eventKeys = (id: string, m: RawMatch, event: MatchEvent): string[] => [...keysFor(id, m), ...keyed('p', event.batter?.key)];

const bitsFor = (wanted: Wanted, id: string, m: RawMatch): number => keysFor(id, m).reduce((bits, k) => bits | (wanted[k] ?? 0), 0);

const audienceBits = (wanted: Wanted, id: string, m: RawMatch, event: MatchEvent): number =>
  eventKeys(id, m, event).reduce((bits, k) => bits | (wanted[k] ?? 0), 0);

/** Players' names for their alerts, or null when the lookup fails. */
async function playerNames(keys: string[]): Promise<Map<string, string> | null> {
  try {
    const body = (await readShaped('/mapping', new URLSearchParams({ p: keys.slice(0, 200).join(',') }))) as { players?: Array<{ key: string; name?: string }> };
    return new Map((body.players ?? []).filter((p) => p.name).map((p) => [p.key, p.name!]));
  } catch (err) {
    console.warn('push: player names failing', String(err));
    return null;
  }
}

async function readShaped(path: string, search: URLSearchParams): Promise<unknown> {
  const route = matchRoute(path);
  if (!route) throw new Error(`No route ${path}`);
  const raw = await readUpstreamJson(route, readParams(route, search));
  return SHAPES[route.match]?.(raw) ?? raw;
}

/** How long until the next look: often while scores move, rarely overnight, and early for a start. */
export function pace(followed: RawMatch[], now: number, quietFor: number): number {
  let wait = MAX_SLEEP_MS;
  for (const m of followed) {
    const status = toMatchStatus(m);
    if (status === 'LIVE') {
      wait = Math.min(wait, quietFor < 15 * MINUTE ? LIVE_MS : quietFor < 60 * MINUTE ? 2 * MINUTE : 5 * MINUTE);
    } else if (status === 'UPCOMING') {
      const start = startOf(m);
      // Some fixtures carry a countdown instead of a time.
      const until = start === null ? -Infinity : start - now;
      if (until > EARLY_MS) wait = Math.min(wait, until - EARLY_MS);
      // Late starts: closely for the first hour, then now and again.
      else wait = Math.min(wait, until > -60 * MINUTE ? MINUTE : 5 * MINUTE);
    }
  }
  return wait;
}
