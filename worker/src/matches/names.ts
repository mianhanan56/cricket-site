import { listKeys, type RawMatch } from './decode';
import { merge, remember, splitKnown, type Bucket, type MapEntry, type Mapping } from '../names';
import { KEY, type ParamValue } from '../routes';
import { cleanKey, cleanVenueName, type NamedEntry, type Names } from '../shared';

/** /mapping's own ceiling per bucket. */
const BATCH = 200;

/** Asks /mapping for keys nothing in memory names. */
export type ReadNames = (keys: Record<string, ParamValue>) => Promise<Partial<Mapping>>;

const MAX_NAME = 200;
const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v.slice(0, MAX_NAME) : undefined);

// After a failed read, so a names outage doesn't hold up every read of the scores.
const REST_MS = 10_000;
let restUntil = 0;

// A list short of more than this is worse than the older full one readers already hold.
const MIN_NAMED = 0.9;

/**
 * The rows with their names. While names can't be read, a match or two with an unnamed side waits
 * and the rest go on; rejects when that would leave a real part of the list out.
 */
export async function nameRows(rows: Array<[string, RawMatch]>, read: ReadNames): Promise<{ rows: Array<[string, RawMatch]>; names: Names }> {
  const { names, complete } = await resolveNames(listKeys(rows), read);
  if (complete) return { rows, names };
  const named = rows.filter(([, m]) => names.t.has(cleanKey(m.team1Key)) && names.t.has(cleanKey(m.team2Key)));
  if (named.length < rows.length * MIN_NAMED) throw new Error('names unavailable');
  return { rows: named, names };
}

/** Names for these keys, from memory first. `complete` is false when the rest couldn't be read. */
export async function resolveNames(wanted: Record<keyof Names, string[]>, read: ReadNames): Promise<{ names: Names; complete: boolean }> {
  let complete = true;
  const kinds = Object.keys(wanted) as Array<keyof Names>;
  const keys = Object.fromEntries(kinds.map((k) => [k, [...new Set(wanted[k])].filter((key) => KEY.test(key)).sort()]));
  const found: Record<keyof Names, Map<string, NamedEntry>> = { t: new Map(), v: new Map(), s: new Map(), p: new Map() };

  for (let at = 0; kinds.some((k) => keys[k].length > at); at += BATCH) {
    const params: Record<Bucket, ParamValue> = { t: [], v: [], s: [], p: [], u: [] };
    for (const k of kinds) params[k] = keys[k].slice(at, at + BATCH);
    const { held, rest } = splitKnown(params);
    let mapping = held;
    if (rest && Date.now() < restUntil) complete = false;
    else if (rest) {
      try {
        const fetched = await read(rest);
        remember(rest, fetched);
        mapping = merge(held, fetched);
      } catch (err) {
        console.warn('names failing', String(err));
        restUntil = Date.now() + REST_MS;
        complete = false;
      }
    }
    for (const k of kinds) {
      for (const entry of mapping[k]) {
        if (typeof entry?.f_key !== 'string') continue;
        // A series with no name reads as "Cricket", not as its key.
        if (k !== 's' || text(entry.n)) found[k].set(entry.f_key, named(k, entry));
      }
    }
  }
  return { names: found, complete };
}

function named(kind: Bucket, entry: MapEntry): NamedEntry {
  const name = text(entry.n);
  return { name: kind === 'v' ? cleanVenueName(name) : (name ?? entry.f_key), shortName: text(entry.sn) };
}
