// What a browser may sign up for. Pure, so the rules are tested without a Durable Object.

import { fromBase64Url, type PushTarget } from './encrypt';

export const MOMENTS = { start: 1, wicket: 2, result: 4, team: 8, fifty: 16, hundred: 32 } as const;
export type Moment = keyof typeof MOMENTS;
/** A batter's 50 and 100, the only moments a player can be followed for. */
export const BATTER = MOMENTS.fifty | MOMENTS.hundred;

export const MAX_BODY_BYTES = 8_192;
const MAX_ENDPOINT_CHARS = 1_024;
export const MAX_WANTS = 100;
/** Any match, or a team, series, match or player. */
const WANT = /^(\*|[tsmp]:[A-Za-z0-9]{1,12})$/;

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
  /**
   * MOMENTS bits by "*", "t:<team>", "s:<series>", "m:<match>" or "p:<player>", in key order. Empty
   * when nothing asked for can be sent.
   */
  wants: Record<string, number>;
}

/** A browser swapping its own address: what it wants stays as it was. */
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

/** What a browser is told of its sign-up: what was kept, which can be less than it asked for. */
export const accepted = ({ wants }: SignUp) =>
  Object.fromEntries(Object.entries(wants).map(([k, bits]) => [k, (Object.keys(MOMENTS) as Moment[]).filter((m) => bits & MOMENTS[m])]));

/** Unknown moments and keys are left out, players keep only 50s and 100s, and past MAX_WANTS keys the rest. */
function readWants(raw: unknown): Record<string, number> | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const kept: Array<[string, number]> = [];
  for (const [key, moments] of Object.entries(raw)) {
    if (kept.length >= MAX_WANTS) break;
    if (!WANT.test(key) || !Array.isArray(moments)) continue;
    let bits = moments.reduce<number>((b, m) => b | (typeof m === 'string' && Object.hasOwn(MOMENTS, m) ? MOMENTS[m as Moment] : 0), 0);
    if (key.startsWith('p:')) bits &= BATTER;
    if (bits) kept.push([key, bits]);
  }
  return Object.fromEntries(kept.sort(([a], [b]) => (a < b ? -1 : 1)));
}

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

  const wants = readWants(b.wants);
  return wants && { endpoint, p256dh, auth, wants };
}
