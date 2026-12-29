// What a browser may sign up for. Pure, so the rules are tested without a Durable Object.

import { KEY } from '../routes';
import { fromBase64Url, type PushTarget } from './encrypt';

export const MOMENTS = { start: 1, wicket: 2, result: 4 } as const;
export type Moment = keyof typeof MOMENTS;

export const MAX_BODY_BYTES = 8_192;
const MAX_ENDPOINT_CHARS = 1_024;
export const MAX_FOLLOWS = 60;

// The hub posts to whatever address it is given, so only the browsers' own push services are taken.
const SERVICES = [
  /^fcm\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

/** Base64, with only what has to be escaped escaped. */
const WINDOWS_QUERY = /^\?token=(?:[\w.~-]|%(?:2B|2F|3D))+$/i;

export interface SignUp extends PushTarget {
  /** "t:<team key>" and "s:<series key>", sorted. Empty when nothing asked for can be followed. */
  follows: string[];
  /** MOMENTS bits. */
  moments: number;
}

/** A browser swapping its own address: the follows stay as they were. */
export interface Renewal extends PushTarget {
  replaces: string;
}

export function readEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_ENDPOINT_CHARS) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  // Other spellings of one address would each take a place.
  if (raw.includes('#') || url.pathname.includes('%') || url.pathname.includes('//')) return null;
  if (raw.includes('?') && !(url.hostname.endsWith('.notify.windows.com') && WINDOWS_QUERY.test(url.search))) return null;
  if (!SERVICES.some((s) => s.test(url.hostname))) return null;
  return url.href.replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase());
}

function bytes(raw: unknown, length: number): string | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  try {
    return fromBase64Url(raw).length === length ? raw : null;
  } catch {
    return null;
  }
}

const keysOf = (raw: unknown, prefix: string): string[] | null =>
  Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && KEY.test(k)).map((k) => `${prefix}:${k}`) : null;

/** What a browser is told of its sign-up: the follows and moments kept, which can be fewer than it asked for. */
export const accepted = ({ follows, moments }: SignUp) => ({
  teams: follows.filter((f) => f.startsWith('t:')).map((f) => f.slice(2)),
  series: follows.filter((f) => f.startsWith('s:')).map((f) => f.slice(2)),
  moments: (Object.keys(MOMENTS) as Moment[]).filter((m) => moments & MOMENTS[m]),
});

export function readSignUp(body: unknown): SignUp | Renewal | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const keys = (typeof b.keys === 'object' && b.keys !== null ? b.keys : {}) as Record<string, unknown>;
  const endpoint = readEndpoint(b.endpoint);
  const p256dh = bytes(keys.p256dh, 65);
  const auth = bytes(keys.auth, 16);
  if (!endpoint || !p256dh || !auth) return null;

  if (b.replaces !== undefined) {
    const replaces = readEndpoint(b.replaces);
    return replaces ? { endpoint, p256dh, auth, replaces } : null;
  }

  const teams = keysOf(b.teams, 't');
  const series = keysOf(b.series, 's');
  if (!teams || !series || !Array.isArray(b.moments) || !b.moments.length) return null;
  if (!(b.teams as unknown[]).length && !(b.series as unknown[]).length) return null;
  const follows = [...new Set([...teams, ...series])].slice(0, MAX_FOLLOWS).sort();
  const moments = b.moments.reduce<number>((bits, m) => bits | (Object.hasOwn(MOMENTS, m) ? MOMENTS[m as Moment] : 0), 0);
  return { endpoint, p256dh, auth, follows, moments };
}
