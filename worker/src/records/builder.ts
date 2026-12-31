// Builds calendar-year records from every men's international scorecard, a few dozen upstream
// calls every 5 minutes until the history is in (about a day), then an hourly look for new
// results. It stops for good on a challenge (401/403, Cloudflare's challenge header, or a web
// page where JSON should be): that is not something this Worker gets past (README). Bump
// BUILDER_EPOCH to start again after one.
//
// A match counts when its fixture row is a finished Test, ODI or T20I (`fo` is blank on most
// older rows) and both sides are international teams by the upstream's own records, which
// leaves out A sides, XIs, U19 and the women's sides that appear in the men's list.
// "T20" adds the competitions with official T20 status to the T20Is, as Cricinfo counts them:
// the main leagues (T20_COMPETITIONS), official series from the mixed bag by name, and The Hundred.

import { DurableObject } from 'cloudflare:workers';
import type { ParamValue, RouteDef } from '../routes';
import { fetchUpstream, READ_DEADLINE_MS } from '../upstream';
import { isCard, readCard } from './card';
import {
  bestBowling,
  highScores,
  packMatch,
  playerInRivalry,
  rankRivalry,
  rankTally,
  Tally,
  unpackMatch,
  type YearMatch,
} from './totals';

export const BUILDER_EPOCH = 1;

/** The upstream's `ft` codes: 3 Test, 1 ODI, 2 T20I. */
export const FORMATS = [3, 1, 2] as const;
/** Stored code of the league and domestic T20 matches, which are only ever published inside T20. */
export const LEAGUES = 6;
/** Published code of T20Is and those matches together. */
export const T20 = 20;
/** The Hundred's own list (the upstream's `ft` 5). Its matches are stored as LEAGUES. */
export const HUNDRED = 5;
const T20_PARTS = [2, LEAGUES];
/** The lists T20 is read from: a T20 year is complete once all three have passed it. */
const T20_WALKS = [2, LEAGUES, HUNDRED];
const WALKED = [...FORMATS, LEAGUES, HUNDRED];
// Fixture `st` codes with official T20 status: IPL 5, BBL 6, CPL 7, BPL 9, PSL 11, T20 Blast 20,
// SA20 24, ILT20 25, MLC 28, Super Smash 29, LPL 31, Syed Mushtaq Ali 39. Left out: 4, 16 and 17
// (Indian state leagues), 8 (Nepal), 30.
const T20_COMPETITIONS = new Set([5, 6, 7, 9, 11, 20, 24, 25, 28, 29, 31, 39]);
// Domestic cups, A sides and minor leagues alike; only the official series by name count.
const MIXED = 27;
const THE_HUNDRED = 18;
// Checked against Cricinfo's 2026 T20 tallies; Pakistan's qualifiers and Sharjah Hundred are not official.
const OFFICIAL_SERIES = new RegExp(
  '\\b(CSA (T20 Challenge|Pro T20|Provincial T20)|Pakistan National T20|National T20 Cup|Champions T20 Cup|' +
    'Shpageeza|Afghanistan National T20|Qosh Tepa|National Cricket League T20|Bangladesh T20 Cup|SLC T20|' +
    'Zimbabwe Domestic T20|Inter-Provincial (T20|Twenty20)|Super Smash|Global Super League|Global T20 Canada|' +
    'Champions League (T20|Twenty20)|Emerging Asia Cup|Asia Cup Rising Stars|England Lions)\\b|' +
    '\\b(England|Australia|South Africa|India|Pakistan|Sri Lanka|West Indies|New Zealand|Bangladesh|Zimbabwe|Afghanistan|Ireland) A\\b',
  'i'
);
const NOT_OFFICIAL = /qualifier|women|legend|warm|veteran|masters/i;
const SERIES_MISSES = 3;
const SERIES_MISS_GAP_MS = 60 * 60_000;
export const officialSeries = (name: string) => OFFICIAL_SERIES.test(name) && !NOT_OFFICIAL.test(name);
const LABELS = new Set(['', 'null', 'Test', 'ODI', 'T20I']);
const FIRST_YEAR = 1877;
// Where each format's list runs out (Tests from Dec 1949, ODIs 1971, T20Is 2005): an empty page
// before then is a hiccup, not the end, unless it keeps coming back.
const WALK_ENDS: Record<number, number> = {
  3: Date.UTC(1953, 0, 1), 1: Date.UTC(1975, 0, 1), 2: Date.UTC(2006, 0, 1), [LEAGUES]: Date.UTC(2004, 0, 1),
  [HUNDRED]: Date.UTC(2021, 7, 1),
};
const EMPTY_PAGES_TO_END = 3;
/** Empty pages count towards the end of a walk at most this often, so a brief outage of `[]` can't end it. */
const EMPTY_PAGE_GAP_MS = 30 * 60_000;

// The free plan allows 50 subrequests an invocation.
const CALLS_PER_TICK = 40;
const PAGES_PER_FORMAT = 4;
// The leagues' list is the longest by far (every level of T20 in one), so its walk reads more a tick.
const LEAGUE_WALK_PAGES = 8;
/** The all-time T20 lists are ranked from every stored match: at most this often while cards land. */
const ALL_TIME_MS = 60 * 60_000;
const WIDTH = 4;
const TICK_MS = 5 * 60_000;
const UPKEEP_MS = 60 * 60_000;
const PAUSE_MS = 60 * 60_000;
const RETRY_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
const DAY_MS = 86_400_000;
/** Upkeep reads back until it is this far behind the newest result it had already seen. */
const UPKEEP_OVERLAP_MS = 7 * DAY_MS;
// Rows written are the free plan's tightest daily limit (100k, account-wide), and LiveHub's
// alarms spend them too. Past this many in a UTC day the builder waits for the next one.
const WRITES_PER_DAY = 40_000;
// The leagues' first walk alone is tens of thousands of rows: it stops for the day here, leaving the rest for the internationals.
const LEAGUE_WRITES_PER_DAY = 25_000;
/** Rows read for requests, of the 5M a day the account shares: past it requests are refused, never the live scores. */
export const READS_PER_DAY = 1_500_000;
// Idle, this object is dropped from memory within seconds: a tally is saved once it is worth a write.
const READS_SAVED_AT = 100;
/** A finished match with no innings this long after it started was abandoned, not slow to fill. */
const EMPTY_AFTER_MS = 3 * DAY_MS;

const FIXTURES: RouteDef = { match: 'records:fixtures', base: 'stats', path: '/fixture/getFixture', method: 'POST', ttl: 0,
  buildBody: (p) => ({
    tl: p.format === LEAGUES ? [5, 2, 0] : p.format === HUNDRED ? [5, HUNDRED, 0] : [5, p.format, 7], page: p.page, wise: '1', type: '0', lang: 'en', formatType: '',
  }) };
const CARD: RouteDef = { match: 'records:card', base: 'php', path: '/getSC4', method: 'GET', ttl: 0 };
const SERIES: RouteDef = { match: 'records:series', base: 'oc', path: '/mapping/getHomeMapData', method: 'POST', ttl: 0,
  headers: { type: 'home' }, buildBody: (p) => ({ s: p.keys, lc: 'en' }) };
const TEAM_QUERY =
  'query getFinalData($team: String) { getFinalData(ty: 0, sea: "-1", stid: 1, is_t: 0, v: "-1", tf: $team, ' +
  'gst: 1, gnvt: 1, gfs: 1, page: 1, f: -1) { Bt { fk } } }';
const TEAM: RouteDef = { match: 'records:team', base: 'graphql', path: '/graphql', method: 'POST', ttl: 0,
  buildBody: (p) => ({ operationName: 'getFinalData', query: TEAM_QUERY, variables: { team: p.team } }) };

// `type` codes of the lists only years have; /records/top's stop at 6.
const HIGH_SCORES = 7;
const BEST_BOWLING = 8;

class Halt extends Error {}
class Busy extends Error {}
const stops = (reason: unknown) => reason instanceof Halt || reason instanceof Busy;

/**
 * One upstream body as JSON. Throws Halt on a challenge, Busy on a 429. An HTML error page with a
 * 5xx is an outage, not a challenge; HTML in a 200 is. The deadline also covers the body read.
 */
async function read(route: RouteDef, params: Record<string, ParamValue>): Promise<unknown> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new Error(`no answer on ${route.match}`));
    }, READ_DEADLINE_MS);
  });
  const work = (async () => {
    const res = await fetchUpstream(route, params, stop.signal);
    if (!res.ok) await res.body?.cancel();
    if (res.status === 401 || res.status === 403 || res.headers.has('cf-mitigated')) {
      throw new Halt(`upstream ${res.status} on ${route.match}`);
    }
    if (res.status === 429) throw new Busy();
    if (!res.ok) throw new Error(`upstream ${res.status} on ${route.match}`);
    const text = await res.text();
    if ((res.headers.get('Content-Type') ?? '').includes('text/html') || text.trimStart().startsWith('<')) {
      throw new Halt(`a web page on ${route.match}`);
    }
    return JSON.parse(text) as unknown;
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type Outcome<R> = { ok: true; value: R } | { ok: false; reason: unknown };

/**
 * Runs `work` over `items`, `width` at a time. After a Halt or Busy no lane starts another
 * item, so a challenge costs at most the calls already in flight; the rest stay undefined.
 */
async function pool<T, R>(items: T[], width: number, work: (item: T) => Promise<R>): Promise<Array<Outcome<R> | undefined>> {
  const out: Array<Outcome<R> | undefined> = new Array(items.length).fill(undefined);
  let next = 0;
  let stopped = false;
  const lane = async () => {
    while (!stopped && next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await work(items[i]) };
      } catch (reason) {
        out[i] = { ok: false, reason };
        if (stops(reason)) stopped = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
  return out;
}

/** The Halt or Busy a batch ran into, if any. */
const stopIn = (results: Array<Outcome<unknown> | undefined>) =>
  results.find((r): r is { ok: false; reason: unknown } => r !== undefined && !r.ok && stops(r.reason))?.reason;

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const describe = (err: unknown) => String(err instanceof Error ? err.message : err).replace(/https?:\/\/\S+/g, '').slice(0, 160);

export interface FixtureRow {
  mf?: unknown;
  status?: unknown;
  ft?: unknown;
  fo?: unknown;
  t1f?: unknown;
  t2f?: unknown;
  date?: unknown;
  t?: unknown;
  result?: unknown;
  st?: unknown;
  sf?: unknown;
}

/** A league row the walk can't place without its series' name. */
export const needsSeries = (row: FixtureRow): row is FixtureRow & { sf: string } =>
  row.ft === 2 && row.fo === 'T20' && Number(row.st) === MIXED && typeof row.sf === 'string' && !!row.sf;

/**
 * A finished match from a row of `list`'s fixtures, or null. Year is the local start date's.
 * `official` says whether a mixed-bag series counts.
 */
export function fixtureMatch(row: FixtureRow, list: number, official: (series: string) => boolean = () => false) {
  if (typeof row.mf !== 'string' || !row.mf || row.status !== 2) return null;
  const format = list === HUNDRED ? LEAGUES : list;
  if (list === HUNDRED) {
    if (row.ft !== HUNDRED || Number(row.st) !== THE_HUNDRED) return null;
  } else if (list === LEAGUES) {
    if (row.ft !== 2 || row.fo !== 'T20') return null;
    if (!T20_COMPETITIONS.has(Number(row.st)) && !(needsSeries(row) && official(row.sf))) return null;
  } else if (row.ft !== format || !LABELS.has(row.fo === undefined || row.fo === null ? '' : String(row.fo))) {
    return null;
  }
  if (typeof row.t1f !== 'string' || typeof row.t2f !== 'string' || !row.t1f || !row.t2f) return null;
  if (typeof row.t !== 'number' || !Number.isFinite(row.t)) return null;
  const year = Number(String(row.date ?? '').split('/')[2]) || new Date(row.t).getUTCFullYear();
  if (!Number.isInteger(year) || year < FIRST_YEAR || year > 2100) return null;
  const result = typeof row.result === 'string' && row.result.trim() ? row.result.trim() : null;
  return { key: row.mf, format, year, t: row.t, t1: row.t1f, t2: row.t2f, result };
}

type Row = Record<string, SqlStorageValue>;
type Budget = { left: number };
/** Per format the years built; `allTime` the formats whose all-time lists are built here (T20). */
type Years = { years: Record<string, number[]>; building: boolean; allTime: number[] };

export class RecordsBuilder extends DurableObject<unknown> {
  private sql: SqlStorage;
  /** Rows written this invocation. */
  private written = 0;
  /** Rows read for requests and not yet in the day's tally. */
  private read = 0;
  /** What went wrong this tick, for /status. */
  private failures: string[] = [];
  /** Whether the leagues' walk and cards may still write today. */
  private leagueRoom = true;
  /** Mixed-bag series names by key, loaded on first use. */
  private seriesNames: Map<string, string> | null = null;
  /** What requests have read since the last run. Rows read are a daily allowance the whole account shares. */
  private yearsRead: Years | null = null;
  private readonly pairsRead = new Map<string, Row[]>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // matches.state: 0 waiting for its card, 1 counted, 2 not counted (no play, or not international).
    // Keyed by year first, so a year's rebuild reads only its own rows without a second index.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS teams (key TEXT PRIMARY KEY, intl INTEGER);
      CREATE TABLE IF NOT EXISTS matches (
        year INTEGER, format INTEGER, key TEXT, t INTEGER, t1 TEXT, t2 TEXT,
        state INTEGER DEFAULT 0, tries INTEGER DEFAULT 0, next_at INTEGER DEFAULT 0, data TEXT,
        PRIMARY KEY (year, format, key)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS waiting ON matches(t) WHERE state = 0;
      CREATE TABLE IF NOT EXISTS lists (
        format INTEGER, year INTEGER, matches INTEGER, waiting INTEGER, stuck INTEGER, noplay INTEGER, body TEXT,
        PRIMARY KEY (format, year));
      CREATE TABLE IF NOT EXISTS series (key TEXT PRIMARY KEY, name TEXT, misses INTEGER DEFAULT 0, missed_at INTEGER DEFAULT 0);
    `);
    const schema = Number(this.meta('schema') ?? 0);
    if (schema < 2) this.migrate();
    if (schema < 3) this.migrateOfficial();
  }

  /** v3: the leagues' list is walked again for the official mixed-bag series it skipped; stored matches stay. */
  private migrateOfficial(): void {
    for (const k of ['walk', 'reach', 'walked', 'empties', 'empty_at', 'up', 'upmax', 'upkeep_at']) this.setMeta(`${k}:${LEAGUES}`, null);
    this.setMeta('t20_all_at', null);
    this.setMeta('t20_all_due', null);
    this.setMeta('schema', 3);
  }

  /** v2: each match's result sentence, and an index for one pair of sides' meetings. */
  private migrate(): void {
    try {
      this.sql.exec('ALTER TABLE matches ADD COLUMN result TEXT');
    } catch (err) {
      if (!/duplicate column/i.test(describe(err))) throw err;
    }
    // Indexing every stored match is real rows written: they go on today's tally like a tick's.
    const index = this.sql.exec('CREATE INDEX IF NOT EXISTS pair ON matches(t1, t2)');
    index.toArray();
    const now = Date.now();
    this.setMeta('writes', `${dayOf(now)}:${this.writesToday(now) + index.rowsWritten}`);
    // Matches listed before v2 have no result: each format's list is read once more for them.
    if (this.sql.exec('SELECT 1 FROM matches LIMIT 1').toArray().length) for (const f of FORMATS) this.setMeta(`fill:${f}`, 0);
    this.setMeta('schema', 2);
  }

  private run(query: string, ...bindings: SqlStorageValue[]): number {
    const cursor = this.sql.exec(query, ...bindings);
    cursor.toArray();
    this.written += cursor.rowsWritten;
    return cursor.rowsWritten;
  }

  private meta(k: string): string | null {
    const row = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return row ? String(row.v) : null;
  }

  private num(k: string): number | null {
    const v = this.meta(k);
    return v === null ? null : Number(v);
  }

  private setMeta(k: string, v: string | number | null): void {
    if (v === null) this.run('DELETE FROM meta WHERE k = ?', k);
    else this.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }

  /** Rows written so far on `now`'s UTC day. */
  private writesToday(now: number): number {
    const [day, n] = (this.meta('writes') ?? '').split(':');
    return day === dayOf(now) ? Number(n) || 0 : 0;
  }

  private readsToday(now: number): number {
    const [day, n] = (this.meta('reads') ?? '').split(':');
    return (day === dayOf(now) ? Number(n) || 0 : 0) + this.read;
  }

  private saveReads(now: number): void {
    if (this.read < READS_SAVED_AT) return;
    this.setMeta('reads', `${dayOf(now)}:${this.readsToday(now)}`);
    this.read = 0;
  }

  /** A request's read, counted against the day's. */
  private rows(query: string, ...bindings: SqlStorageValue[]): Row[] {
    const cursor = this.sql.exec(query, ...bindings);
    const rows = cursor.toArray();
    this.read += cursor.rowsRead;
    return rows;
  }

  private halted(): string | null {
    const raw = this.meta('halted');
    if (!raw) return null;
    const { epoch, reason } = JSON.parse(raw) as { epoch: number; reason: string };
    return epoch === BUILDER_EPOCH ? reason : null;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    await this.ensureAlarm();
    if (url.pathname === '/kick') return Response.json({ ok: true });
    const now = Date.now();
    if (this.readsToday(now) >= READS_PER_DAY) return Response.json({ error: 'Try again tomorrow' }, { status: 503 });
    try {
      return this.answer(url);
    } finally {
      this.saveReads(now);
    }
  }

  private answer(url: URL): Response {
    const q = url.searchParams;
    switch (url.pathname) {
      case '/year':
        return this.year(Number(q.get('format')), Number(q.get('year')), Number(q.get('type')), Number(q.get('page')));
      case '/years':
        return Response.json(this.years());
      case '/t20':
        return this.year(T20, 0, Number(q.get('type')), Number(q.get('page')));
      case '/rivalry':
        return this.rivalry(q.get('a') ?? '', q.get('b') ?? '', q.get('p'));
      case '/status':
        return Response.json(this.status());
      default:
        return Response.json({ ok: true });
    }
  }

  private async ensureAlarm(): Promise<void> {
    if (this.halted()) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 1_000);
  }

  // Never throws: a thrown alarm is retried by the runtime within seconds, which would repeat a
  // whole tick's calls. Whatever happens, the next alarm is set in `finally` (none once halted).
  async alarm(): Promise<void> {
    const now = Date.now();
    let next: number | null = now + TICK_MS;
    try {
      if (this.halted()) {
        next = null;
        return;
      }
      const paused = this.num('paused_until') ?? 0;
      if (paused > now) {
        next = paused;
        return;
      }
      if (this.writesToday(now) >= WRITES_PER_DAY) {
        next = Math.ceil((now + 1) / DAY_MS) * DAY_MS + TICK_MS;
        return;
      }
      this.written = 0;
      this.failures = [];
      this.leagueRoom = this.writesToday(now) < LEAGUE_WRITES_PER_DAY;
      const touched = new Set<string>();
      const budget = { left: CALLS_PER_TICK };
      try {
        await this.list(now, budget, touched);
        await this.fill(now, budget, touched);
        await this.checkTeams(budget);
        await this.readCards(now, budget, touched);
      } catch (err) {
        if (err instanceof Halt) {
          console.warn('records builder halted', err.message);
          this.setMeta('halted', JSON.stringify({ epoch: BUILDER_EPOCH, reason: err.message, at: now }));
        } else if (err instanceof Busy) {
          this.setMeta('paused_until', now + PAUSE_MS);
        } else {
          this.failures.push(describe(err));
        }
      }
      try {
        this.rebuild(touched, now);
        this.publish();
      } catch (err) {
        this.failures.push(`rebuild: ${describe(err)}`);
      }
      this.setMeta('last_tick', now);
      this.setMeta('last_error', this.failures.length ? `${new Date(now).toISOString()} ${this.failures.slice(0, 3).join('; ')}` : null);
      this.setMeta('writes', `${dayOf(now)}:${this.writesToday(now) + this.written + 1}`);
      next = this.halted() ? null : this.nextTick(now);
    } catch (err) {
      console.warn('records builder tick failed', describe(err));
    } finally {
      // Only a run changes the store, so what was read from it stands until the next.
      this.yearsRead = null;
      this.pairsRead.clear();
      if (next !== null) await this.ctx.storage.setAlarm(next).catch(() => undefined);
    }
  }

  private nextTick(now: number): number {
    const paused = this.num('paused_until') ?? 0;
    if (paused > now) return paused;
    const listing = WALKED.some((f) => !this.meta(`walked:${f}`) || this.meta(`up:${f}`) !== null || this.filling(f));
    const due = this.sql.exec('SELECT 1 FROM matches WHERE state = 0 AND next_at <= ? LIMIT 1', now).toArray().length > 0;
    const unknown = this.sql.exec('SELECT 1 FROM teams WHERE intl IS NULL LIMIT 1').toArray().length > 0;
    if (listing || due || unknown) return now + TICK_MS;
    const upkeep = Math.min(...WALKED.map((f) => this.num(`upkeep_at:${f}`) ?? now));
    const retry = Number(this.sql.exec('SELECT MIN(next_at) AS at FROM matches WHERE state = 0').one().at ?? Infinity);
    return Math.max(now + TICK_MS, Math.min(upkeep, retry));
  }

  /**
   * Each format's results, newest first. The first walk goes back to the start of the list;
   * after it, an hourly upkeep pass reads back from today until it overlaps the newest result
   * the last pass saw, so a gap of any length (an outage, a halt) is caught up.
   * Pages count back from today, so a new day shifts them: each tick re-reads its last page.
   */
  private async list(now: number, budget: Budget, touched: Set<string>): Promise<void> {
    const jobs: Array<{ format: number; page: number; walking: boolean }> = [];
    for (const f of WALKED) {
      const walking = !this.meta(`walked:${f}`);
      const upkeepDue = (this.num(`upkeep_at:${f}`) ?? 0) <= now;
      const from = walking ? this.num(`walk:${f}`) ?? 0 : this.num(`up:${f}`) ?? (upkeepDue ? 0 : null);
      if (from === null || ((f === LEAGUES || f === HUNDRED) && walking && !this.leagueRoom)) continue;
      const pages = walking && f === LEAGUES ? LEAGUE_WALK_PAGES : PAGES_PER_FORMAT;
      // One call is kept back for the names of any new mixed-bag series the leagues' pages bring.
      const room = f === LEAGUES || f === HUNDRED ? budget.left - 1 : budget.left;
      for (let i = 0; i < pages && jobs.length < room; i++) jobs.push({ format: f, page: from - i, walking });
    }
    if (!jobs.length) return;
    budget.left -= jobs.length;

    const results = await pool(jobs, WIDTH, (j) => read(FIXTURES, { format: j.format, page: j.page }));
    const halt = stopIn(results);

    // Pages are taken in order per format: each format stops at its first failed or empty page.
    const stopped = new Set<number>();
    // On a halt the names can't be asked for, so no league page is taken without them.
    if (halt || !(await this.nameSeries(jobs, results, budget, now))) stopped.add(LEAGUES);
    results.forEach((r, i) => {
      const { format, page, walking } = jobs[i];
      if (stopped.has(format)) return;
      if (!r || !r.ok || !Array.isArray(r.value)) {
        if (r && !r.ok && !stops(r.reason)) this.failures.push(`list ${format}: ${describe(r.reason)}`);
        if (r?.ok) this.failures.push(`list ${format}: not a list`);
        stopped.add(format);
        return;
      }
      const rows = r.value as FixtureRow[];
      const more = walking ? this.walked(format, page, rows, now, touched) : this.upkept(format, page, rows, now, touched);
      if (!more) stopped.add(format);
    });
    if (halt) throw halt;
  }

  private series(): Map<string, string> {
    this.seriesNames ??= new Map(this.sql.exec('SELECT key, name FROM series WHERE name IS NOT NULL').toArray().map((r) => [String(r.key), String(r.name)]));
    return this.seriesNames;
  }

  /**
   * Looks up the names of the mixed-bag series on this tick's league pages that aren't stored yet.
   * False while any is unnamed: the pages are read again next tick rather than taken without them.
   */
  private async nameSeries(
    jobs: Array<{ format: number }>,
    results: Array<Outcome<unknown> | undefined>,
    budget: Budget,
    now: number,
  ): Promise<boolean> {
    const known = this.series();
    const keys = new Set<string>();
    results.forEach((r, i) => {
      if (jobs[i].format !== LEAGUES || !r?.ok || !Array.isArray(r.value)) return;
      for (const row of r.value as FixtureRow[]) if (needsSeries(row) && !known.has(row.sf)) keys.add(row.sf);
    });
    if (!keys.size) return true;
    budget.left -= 1;
    const asked = [...keys].slice(0, 99);
    // A series already named rides along, a different one each time: an answer that names nothing is
    // an outage, not news of dead keys.
    const named = [...known].filter(([, name]) => name);
    const canary = named.length ? named[Math.floor(Math.random() * named.length)][0] : undefined;
    let found: Array<{ f_key?: unknown; n?: unknown }> = [];
    try {
      const body = (await read(SERIES, { keys: canary ? [...asked, canary] : asked })) as { s?: unknown };
      if (Array.isArray(body?.s)) found = body.s;
    } catch (err) {
      if (stops(err)) throw err;
      this.failures.push(`series: ${describe(err)}`);
      return false;
    }
    const names = new Map(found.filter((x) => typeof x.f_key === 'string').map((x) => [String(x.f_key), String(x.n ?? '')]));
    if (!names.size) {
      this.failures.push('series: no names');
      return false;
    }
    let open = keys.size > asked.length;
    for (const key of asked) {
      const name = names.get(key);
      if (name !== undefined) {
        this.run('INSERT OR REPLACE INTO series (key, name) VALUES (?, ?)', key, name);
        known.set(key, name);
        continue;
      }
      // A key the answers keep leaving out (a removed series) is stored blank after SERIES_MISSES
      // misses an hour apart, so a passing gap upstream loses nothing and a dead key can't stall the walk.
      const row = this.sql.exec('SELECT misses, missed_at FROM series WHERE key = ?', key).toArray()[0];
      let misses = Number(row?.misses ?? 0);
      if (now - Number(row?.missed_at ?? 0) >= SERIES_MISS_GAP_MS) {
        misses += 1;
        const blank = misses >= SERIES_MISSES ? '' : null;
        this.run('INSERT OR REPLACE INTO series (key, name, misses, missed_at) VALUES (?, ?, ?, ?)', key, blank, misses, now);
      }
      if (misses >= SERIES_MISSES) known.set(key, '');
      else open = true;
    }
    return !open;
  }

  /** One page of the first walk. False when the walk stops here (its end, or a page to retry). */
  private walked(format: number, page: number, rows: FixtureRow[], now: number, touched: Set<string>): boolean {
    if (!rows.length) {
      // Page 0 is today on: empty when nothing is scheduled, with the results behind it.
      if (page === 0) return true;
      const ended = (this.num(`reach:${format}`) ?? Infinity) < WALK_ENDS[format];
      // Before anything is listed an empty page is an upstream fault, never the end.
      const counts = this.num(`walk:${format}`) !== null && now - (this.num(`empty_at:${format}`) ?? 0) >= EMPTY_PAGE_GAP_MS;
      const empties = (this.num(`empties:${format}`) ?? 0) + (counts ? 1 : 0);
      if (ended || empties >= EMPTY_PAGES_TO_END) {
        this.setMeta(`walked:${format}`, now);
        this.setMeta(`upkeep_at:${format}`, now + UPKEEP_MS);
        this.setMeta(`empties:${format}`, null);
        this.setMeta(`empty_at:${format}`, null);
      } else if (counts) {
        this.setMeta(`empties:${format}`, empties);
        this.setMeta(`empty_at:${format}`, now);
      }
      return false;
    }
    // The page re-read for overlap says nothing about what lies past the end.
    if (page < (this.num(`walk:${format}`) ?? 1) && this.meta(`empties:${format}`) !== null) this.setMeta(`empties:${format}`, null);
    const { oldest, newest } = this.take(rows, format, touched);
    if (oldest < (this.num(`reach:${format}`) ?? Infinity)) this.setMeta(`reach:${format}`, oldest);
    if (newest > (this.num(`mark:${format}`) ?? -Infinity)) this.setMeta(`mark:${format}`, newest);
    this.setMeta(`walk:${format}`, page);
    return true;
  }

  /** One page of an upkeep pass. False when the pass is over or must resume here next tick. */
  private upkept(format: number, page: number, rows: FixtureRow[], now: number, touched: Set<string>): boolean {
    if (!rows.length) {
      if (page === 0) return true;
      // History doesn't run out behind the newest results: an empty page here is a fault, and the
      // pass resumes from it rather than moving its mark past a gap it never read.
      this.failures.push(`list ${format}: empty page ${page} in upkeep`);
      this.setMeta(`up:${format}`, page + 1);
      return false;
    }
    const mark = this.num(`mark:${format}`) ?? -Infinity;
    const { newest, earliest } = this.take(rows, format, touched);
    const passNewest = Math.max(this.num(`upmax:${format}`) ?? -Infinity, newest);
    if (earliest < mark - UPKEEP_OVERLAP_MS) {
      if (passNewest > mark) this.setMeta(`mark:${format}`, passNewest);
      this.setMeta(`up:${format}`, null);
      this.setMeta(`upmax:${format}`, null);
      this.setMeta(`upkeep_at:${format}`, now + UPKEEP_MS);
      return false;
    }
    this.setMeta(`up:${format}`, page);
    if (passNewest > -Infinity) this.setMeta(`upmax:${format}`, passNewest);
    return true;
  }

  private filling(format: number): boolean {
    return this.meta(`fill:${format}`) !== null;
  }

  /** The once-over for results: every page of each format's list again, from today back to its end. */
  private async fill(now: number, budget: Budget, touched: Set<string>): Promise<void> {
    const jobs: Array<{ format: number; page: number }> = [];
    for (const f of FORMATS) {
      const from = this.num(`fill:${f}`);
      if (from === null) continue;
      for (let i = 0; i < PAGES_PER_FORMAT && jobs.length < budget.left; i++) jobs.push({ format: f, page: from - i });
    }
    if (!jobs.length) return;
    budget.left -= jobs.length;

    const results = await pool(jobs, WIDTH, (j) => read(FIXTURES, { format: j.format, page: j.page }));
    const halt = stopIn(results);
    const stopped = new Set<number>();
    results.forEach((r, i) => {
      const { format, page } = jobs[i];
      if (stopped.has(format)) return;
      if (!r || !r.ok || !Array.isArray(r.value)) {
        if (r && !r.ok && !stops(r.reason)) this.failures.push(`fill ${format}: ${describe(r.reason)}`);
        if (r?.ok) this.failures.push(`fill ${format}: not a list`);
        stopped.add(format);
        return;
      }
      if (!this.filled(format, page, r.value as FixtureRow[], now, touched)) stopped.add(format);
    });
    if (halt) throw halt;
  }

  /** One page of the results pass. False when it stops here: the end, or an empty page to read again. */
  private filled(format: number, page: number, rows: FixtureRow[], now: number, touched: Set<string>): boolean {
    if (!rows.length) {
      if (page === 0) return true;
      // Past the oldest match the walk listed, an empty page is the end; before it, most likely a fault.
      const past = (this.num(`fill_at:${format}`) ?? Infinity) <= (this.num(`reach:${format}`) ?? -Infinity);
      const counts = now - (this.num(`fill_empty_at:${format}`) ?? 0) >= EMPTY_PAGE_GAP_MS;
      const empties = (this.num(`fill_empties:${format}`) ?? 0) + (counts ? 1 : 0);
      if (past || empties >= EMPTY_PAGES_TO_END) {
        for (const k of ['fill', 'fill_at', 'fill_empties', 'fill_empty_at']) this.setMeta(`${k}:${format}`, null);
      } else if (counts) {
        this.setMeta(`fill_empties:${format}`, empties);
        this.setMeta(`fill_empty_at:${format}`, now);
      }
      return false;
    }
    const { earliest } = this.take(rows, format, touched);
    if (earliest < (this.num(`fill_at:${format}`) ?? Infinity)) this.setMeta(`fill_at:${format}`, earliest);
    // Each tick reads its last full page again; only a new one shows the earlier empties were faults.
    if (page < (this.num(`fill:${format}`) ?? 0) && this.meta(`fill_empties:${format}`) !== null) {
      this.setMeta(`fill_empties:${format}`, null);
      this.setMeta(`fill_empty_at:${format}`, null);
    }
    this.setMeta(`fill:${format}`, page);
    return true;
  }

  /** Inserts a page's finished matches. `earliest` is the page's earliest start of any row. */
  private take(rows: FixtureRow[], format: number, touched: Set<string>) {
    let oldest = Infinity;
    let newest = -Infinity;
    let earliest = Infinity;
    for (const row of rows) {
      if (typeof row.t === 'number') earliest = Math.min(earliest, row.t);
      const m = fixtureMatch(row, format, (sf) => officialSeries(this.series().get(sf) ?? ''));
      if (!m) continue;
      newest = Math.max(newest, m.t);
      if (this.insert(m, touched)) oldest = Math.min(oldest, m.t);
    }
    return { oldest, newest, earliest };
  }

  private insert(m: NonNullable<ReturnType<typeof fixtureMatch>>, touched: Set<string>): boolean {
    const added = this.run(
      'INSERT OR IGNORE INTO matches (year, format, key, t, t1, t2, result) VALUES (?, ?, ?, ?, ?, ?, ?)',
      m.year, m.format, m.key, m.t, m.t1, m.t2, m.result
    );
    if (!added) {
      if (m.result) {
        this.run('UPDATE matches SET result = ? WHERE year = ? AND format = ? AND key = ? AND result IS NULL', m.result, m.year, m.format, m.key);
      }
      return false;
    }
    touched.add(`${m.format}:${m.year}`);
    if (m.format !== LEAGUES) this.run('INSERT OR IGNORE INTO teams (key, intl) VALUES (?, NULL), (?, NULL)', m.t1, m.t2);
    return true;
  }

  /** Whether each new side is an international team, by whether the upstream lists any international batting for it. */
  private async checkTeams(budget: Budget): Promise<void> {
    if (budget.left <= 0) return;
    const keys = this.sql.exec('SELECT key FROM teams WHERE intl IS NULL LIMIT ?', budget.left).toArray().map((r) => String(r.key));
    if (!keys.length) return;
    budget.left -= keys.length;
    const results = await pool(keys, WIDTH, (team) => read(TEAM, { team }));
    results.forEach((r, i) => {
      if (!r) return;
      if (!r.ok) {
        if (!stops(r.reason)) this.failures.push(`team: ${describe(r.reason)}`);
        return;
      }
      const data = (r.value as { data?: { getFinalData?: { Bt?: unknown } | null } } | null)?.data?.getFinalData;
      if (!data || !Array.isArray(data.Bt)) {
        this.failures.push('team: no answer in the body');
        return;
      }
      this.run('UPDATE teams SET intl = ? WHERE key = ?', data.Bt.length ? 1 : 0, keys[i]);
    });
    const halt = stopIn(results);
    if (halt) throw halt;
  }

  private async readCards(now: number, budget: Budget, touched: Set<string>): Promise<void> {
    if (budget.left <= 0) return;
    const intl = new Map(
      this.sql.exec('SELECT key, intl FROM teams WHERE intl IS NOT NULL').toArray().map((r) => [String(r.key), r.intl === 1])
    );
    const due = this.sql
      .exec(`SELECT key, format, year, t, t1, t2, tries FROM matches WHERE state = 0 AND next_at <= ?${this.leagueRoom ? '' : ` AND format <> ${LEAGUES}`}
        ORDER BY t DESC LIMIT ?`, now, budget.left * 3)
      .toArray();

    const fetchable: Row[] = [];
    for (const m of due) {
      const league = Number(m.format) === LEAGUES;
      const a = league || intl.get(String(m.t1));
      const b = league || intl.get(String(m.t2));
      if (a === undefined || b === undefined) continue;
      if (!a || !b) {
        this.setMatch(m, 'state = 2');
        touched.add(`${m.format}:${m.year}`);
        continue;
      }
      if (fetchable.length < budget.left) fetchable.push(m);
    }
    if (!fetchable.length) return;
    budget.left -= fetchable.length;

    const results = await pool(fetchable, WIDTH, (m) => read(CARD, { key: String(m.key) }));
    let failed = 0;
    results.forEach((r, i) => {
      if (!r) return;
      const m = fetchable[i];
      const tries = Number(m.tries) + 1;
      const old = now - Number(m.t) > EMPTY_AFTER_MS;
      touched.add(`${m.format}:${m.year}`);
      if (r.ok) {
        const lines = readCard(r.value, [String(m.t1), String(m.t2)], Number(m.format) !== 3);
        if (lines) return this.setMatch(m, 'state = 1, data = ?', packMatch(lines));
        // A card with sides but no innings total was abandoned. An empty body is most likely the
        // same on an old match, but is given its retries first; anything else is an error.
        const empty = Array.isArray(r.value) ? !r.value.length : !!r.value && typeof r.value === 'object' && !Object.keys(r.value).length;
        if (old && (isCard(r.value) || (empty && tries >= RETRY_MS.length))) return this.setMatch(m, 'state = 2');
      } else if (stops(r.reason)) {
        return;
      } else {
        failed++;
      }
      this.setMatch(m, 'tries = ?, next_at = ?', tries, now + (RETRY_MS[tries - 1] ?? DAY_MS));
    });
    if (failed) this.failures.push(`cards: ${failed} failed`);
    const halt = stopIn(results);
    if (halt) throw halt;
  }

  private setMatch(m: Row, set: string, ...values: SqlStorageValue[]): void {
    this.run(`UPDATE matches SET ${set} WHERE year = ? AND format = ? AND key = ?`, ...values, m.year, m.format, m.key);
  }

  /**
   * Recomputes the lists of every year that changed: per format, the three international formats
   * together (-1), T20Is with the leagues (T20), and now and then T20's all-time lists (year 0).
   */
  private rebuild(touched: Set<string>, now: number): void {
    const intl = new Set<number>();
    const t20 = new Set<number>();
    for (const t of touched) {
      const [format, year] = t.split(':').map(Number);
      (format === LEAGUES ? t20 : intl).add(year);
      if (format === 2) t20.add(year);
      if (format === LEAGUES) continue;
      this.store(format, year, this.sql.exec('SELECT state, tries, t, data FROM matches WHERE year = ? AND format = ?', year, format));
    }
    const counted = (year: number, formats: readonly number[], state = '') =>
      this.sql.exec(`SELECT state, tries, t, data FROM matches WHERE year = ? AND format IN (${formats.join(',')})${state}`, year);
    for (const year of intl) this.store(-1, year, counted(year, FORMATS, ' AND state = 1'));
    for (const year of t20) this.store(T20, year, counted(year, T20_PARTS));
    // A change inside the hour since the last all-time build is owed until the hour is up.
    if (t20.size && this.meta('t20_all_at') !== null && this.meta('t20_all_due') === null) this.setMeta('t20_all_due', now);
    const at = this.num('t20_all_at');
    if (at === null ? this.t20Complete() : this.meta('t20_all_due') !== null && at + ALL_TIME_MS <= now) {
      this.store(T20, 0, this.sql.exec(`SELECT state, tries, t, data FROM matches WHERE format IN (${T20_PARTS.join(',')}) AND state = 1`));
      this.setMeta('t20_all_at', now);
      this.setMeta('t20_all_due', null);
    }
  }

  /** Both of T20's lists read back to their start and no card still to come: all-time can't miss a season. */
  private t20Complete(): boolean {
    if (!T20_WALKS.every((f) => this.meta(`walked:${f}`))) return false;
    const waiting = this.sql.exec(
      `SELECT 1 FROM matches WHERE state = 0 AND format IN (${T20_PARTS.join(',')}) AND tries < ? LIMIT 1`, RETRY_MS.length
    ).toArray();
    return !waiting.length;
  }

  // Rows are folded in as they are read: all of T20's matches at once are more than an isolate holds.
  private store(format: number, year: number, rows: Iterable<Row>): void {
    const tally = new Tally();
    let waiting = 0;
    let stuck = 0;
    let noplay = 0;
    for (const r of rows) {
      if (r.state === 1 && typeof r.data === 'string') tally.add(unpackMatch(r.data), Number(r.t));
      else if (r.state === 2) noplay++;
      else if (r.state === 0) Number(r.tries) >= RETRY_MS.length ? stuck++ : waiting++;
    }
    const matches = tally.matches;
    const body = JSON.stringify(rankTally(tally));
    const was = this.sql.exec('SELECT matches, waiting, stuck, noplay, body FROM lists WHERE format = ? AND year = ?', format, year).toArray()[0];
    if (was && was.body === body && was.matches === matches && was.waiting === waiting && was.stuck === stuck && was.noplay === noplay) return;
    this.run(
      `INSERT INTO lists (format, year, matches, waiting, stuck, noplay, body) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(format, year) DO UPDATE SET matches = excluded.matches, waiting = excluded.waiting,
       stuck = excluded.stuck, noplay = excluded.noplay, body = excluded.body`,
      format, year, matches, waiting, stuck, noplay, body
    );
  }

  /**
   * Per format, the years published: every year that has once had all its results in. A year
   * stays listed after that while a new or late match waits (the site keeps its pages), and its
   * lists keep moving as cards land. -1 is a year finished in all three formats.
   */
  years(): Years {
    return (this.yearsRead ??= this.readYears());
  }

  private readYears(): Years {
    const live = this.finished();
    const ready = this.ready();
    const years: Record<string, number[]> = {};
    for (const f of [...FORMATS, -1, T20]) years[f] = [...new Set([...live.years[f], ...(ready[f] ?? [])])].sort((a, b) => b - a);
    return { years, building: live.building, allTime: this.meta('t20_all_at') ? [T20] : [] };
  }

  private ready(): Record<string, number[]> {
    return JSON.parse(this.meta('ready') ?? '{}') as Record<string, number[]>;
  }

  /** Records the years finished for the first time, so they stay published. */
  private publish(): void {
    const live = this.finished().years;
    const ready = this.ready();
    let changed = false;
    for (const [f, list] of Object.entries(live)) {
      const have = new Set(ready[f] ?? []);
      for (const y of list) if (!have.has(y)) (changed = true), have.add(y);
      ready[f] = [...have];
    }
    if (changed) this.setMeta('ready', JSON.stringify(ready));
  }

  /** Per format, the years whose every result is in now. */
  private finished(): Omit<Years, 'allTime'> {
    const rows = this.rows(`SELECT format, year, matches, waiting FROM lists WHERE format IN (${[...FORMATS, T20].join(',')}) AND year > 0`);
    const reach = new Map(
      WALKED.map((f): [number, number] => [f, this.meta(`walked:${f}`) ? -Infinity : this.num(`reach:${f}`) ?? Infinity])
    );
    const listedTo = (f: number, year: number) => (reach.get(f) ?? Infinity) < Date.UTC(year, 0, 1);
    const shown = [...FORMATS, T20];
    const done = new Map<number, Set<number>>(shown.map((f): [number, Set<number>] => [f, new Set<number>()]));
    const open = new Set<number>();
    for (const r of rows) {
      const f = Number(r.format);
      const y = Number(r.year);
      const parts = f === T20 ? T20_WALKS : [f];
      if (Number(r.waiting) > 0 || !parts.every((p) => listedTo(p, y))) {
        if (f !== T20) open.add(y);
      } else if (Number(r.matches) > 0) done.get(f)?.add(y);
    }
    const out: Record<string, number[]> = {};
    for (const f of shown) out[f] = [...done.get(f)!].sort((a, b) => b - a);
    const all = new Set(FORMATS.flatMap((f) => out[f]));
    out[-1] = [...all].filter((y) => !open.has(y) && FORMATS.every((f) => listedTo(f, y))).sort((a, b) => b - a);
    return { years: out, building: FORMATS.some((f) => !this.meta(`walked:${f}`)) || open.size > 0 };
  }

  private year(format: number, year: number, type: number, page: number): Response {
    const ready = year === 0 ? this.years().allTime.includes(format) && type !== HIGH_SCORES && type !== BEST_BOWLING : this.years().years[format]?.includes(year);
    if (ready && (type === HIGH_SCORES || type === BEST_BOWLING)) return this.performances(format, year, type, page);
    const row = ready ? this.rows('SELECT body FROM lists WHERE format = ? AND year = ?', format, year)[0] : undefined;
    if (!row) return Response.json({ error: 'Not built' }, { status: 404 });
    const lists = JSON.parse(String(row.body)) as ReturnType<typeof rankTally>;
    const slice = <T>(list: T[] | undefined) => (list ?? []).slice((page - 1) * 10, page * 10);
    return Response.json(type === 1 ? { bowling: slice(lists.bowling[1]) } : { batting: slice(lists.batting[type]) });
  }

  /**
   * Single-innings lists, ranked from the year's stored matches when asked: every built year has
   * them without a rebuild, and the edge cache holds the answer.
   */
  private performances(format: number, year: number, type: number, page: number): Response {
    const formats = format === -1 ? FORMATS : format === T20 ? T20_PARTS : [format];
    const matches = formats.flatMap((f) =>
      this.rows('SELECT key, format, t, t1, t2, data FROM matches WHERE year = ? AND format = ? AND state = 1', year, f)
        .map((r): YearMatch => ({
          key: String(r.key),
          format: Number(r.format),
          t: Number(r.t),
          t1: String(r.t1),
          t2: String(r.t2),
          lines: unpackMatch(String(r.data)),
        }))
    );
    const from = (page - 1) * 10;
    return Response.json(
      type === HIGH_SCORES
        ? { innings: highScores(matches, year).slice(from, from + 10) }
        : { figures: bestBowling(matches, year).slice(from, from + 10) }
    );
  }

  /** One pair's rows. A made-up pair has none, and isn't kept: there is no end of those. */
  private pairRows(a: string, b: string): Row[] {
    const pair = [a, b].sort().join(':');
    const held = this.pairsRead.get(pair);
    if (held) return held;
    const rows = this.rows(
      `SELECT key, format, t, t1, t2, state, result, data FROM matches
       WHERE ((t1 = ? AND t2 = ?) OR (t1 = ? AND t2 = ?)) AND state <> 2 AND format <> ${LEAGUES} ORDER BY t DESC`,
      a, b, b, a
    );
    if (rows.length) this.pairsRead.set(pair, rows);
    return rows;
  }

  /**
   * Every meeting of two sides, newest first, with the leading run scorers and wicket takers
   * between them. A match with no play is no meeting. `results` is false while the once-over
   * for results still runs, when older meetings can lack theirs.
   */
  /** With `p`, that player's part instead of the leaders: Compare's player v team. */
  private rivalry(a: string, b: string, p: string | null): Response {
    const meetings = this.pairRows(a, b).map((r) => ({
      key: String(r.key),
      format: Number(r.format),
      t: Number(r.t),
      t1: String(r.t1),
      t2: String(r.t2),
      result: typeof r.result === 'string' ? r.result : null,
      lines: r.state === 1 && typeof r.data === 'string' ? unpackMatch(r.data) : null,
    }));
    const ranked = rankRivalry(meetings);
    return Response.json({
      meetings: ranked.meetings,
      ...(p ? { player: playerInRivalry(meetings, p) } : { leaders: ranked.leaders }),
      results: !FORMATS.some((f) => this.filling(f)),
      building: this.years().building,
    });
  }

  private status() {
    const [sum] = this.rows(
      `SELECT SUM(matches) AS counted, SUM(waiting) AS waiting, SUM(stuck) AS stuck, SUM(noplay) AS noplay FROM lists WHERE format IN (${FORMATS.join(',')})`
    );
    const teams = this.rows('SELECT intl, COUNT(*) AS n FROM teams GROUP BY intl');
    const at = (k: string) => this.num(k) || null;
    return {
      epoch: BUILDER_EPOCH,
      halted: this.halted(),
      lastTick: at('last_tick'),
      lastError: this.meta('last_error'),
      pausedUntil: at('paused_until'),
      writesToday: this.writesToday(Date.now()),
      readsToday: this.readsToday(Date.now()),
      formats: Object.fromEntries(
        WALKED.map((f) => [
          f,
          { walked: Boolean(this.meta(`walked:${f}`)), page: this.num(`walk:${f}`) ?? 0, reach: at(`reach:${f}`), newest: at(`mark:${f}`),
            nextUpkeep: at(`upkeep_at:${f}`) },
        ])
      ),
      matches: { counted: Number(sum.counted ?? 0), waiting: Number(sum.waiting ?? 0), stuck: Number(sum.stuck ?? 0), noPlay: Number(sum.noplay ?? 0) },
      // No count of the results missing: it would read every match, for anyone who asks.
      results: { filling: FORMATS.filter((f) => this.filling(f)).map((f) => ({ format: f, page: this.num(`fill:${f}`) })) },
      teams: Object.fromEntries(teams.map((r) => [r.intl === null ? 'unchecked' : r.intl ? 'international' : 'other', Number(r.n)])),
      years: this.years().years,
    };
  }
}
