// What the live hub lets a socket do. Pure, so the rules are tested without a Durable Object.

import { KEY } from './routes';

export const MAX_SOCKETS = 10_000;
// One address can be a whole mobile network behind carrier NAT, so this is loose.
export const MAX_SOCKETS_PER_ADDRESS = 100;
export const MAX_TOPICS_PER_SOCKET = 30;
// Every topic is an upstream poll; the live window is a few dozen matches, a few topics each.
export const MAX_TOPICS = 400;
export const MAX_MESSAGE_CHARS = 4_096;
export const MESSAGE_WINDOW_MS = 10_000;
export const MAX_MESSAGES_PER_WINDOW = 40;
/** A socket that subscribed to nothing for this long gives up its slot when the hub is full. */
export const IDLE_SOCKET_MS = 60_000;

/** A long poll with nothing new is answered empty after this; well under the site proxy's 120s. */
export const POLL_HOLD_MS = 25_000;
/** Score, card and feed change within moments of each other; waiting this long sends them together. */
export const POLL_SETTLE_MS = 300;
/** How long a polled topic keeps refreshing after its last request, which spans the gap between two. */
export const POLL_LEASE_MS = POLL_HOLD_MS + 30_000;
export const MAX_POLLS = 5_000;
// Looser than sockets: a reader who navigates leaves a poll behind until its hold runs out.
export const MAX_POLLS_PER_ADDRESS = 300;

const MAX_TOPICS_PER_MESSAGE = 100;

/** One match's topics. */
export const MATCH_KINDS = ['match', 'balls', 'card', 'feed'] as const;
export type Kind = 'matches' | 'list' | 'events' | (typeof MATCH_KINDS)[number];

/** The two topics that carry the match list itself. */
export const isListKind = (kind: Kind): boolean => kind === 'matches' || kind === 'list';

export interface Attachment {
  topics: string[];
  /** When the socket connected. Absent on one accepted before this field existed. */
  at?: number;
  /** Start of the current message window, and the messages counted in it. */
  window?: number;
  messages?: number;
}

export function parseTopic(topic: unknown): { kind: Kind; key: string } | null {
  if (topic === 'matches' || topic === 'list' || topic === 'events') return { kind: topic, key: '' };
  if (typeof topic !== 'string') return null;
  const [kind, key, extra] = topic.split(':');
  const own = MATCH_KINDS.find((k) => k === kind);
  return own && key && extra === undefined && KEY.test(key) ? { kind: own, key } : null;
}

/**
 * The topics in `asked` a socket may add: well-formed, about a match in the current list
 * (anything else would be a poll of the upstream for a key nobody is playing), and within
 * the socket's and the hub's ceilings.
 */
export function admit(
  asked: readonly unknown[],
  held: ReadonlySet<string>,
  hub: { has(topic: string): boolean; size: number },
  isKnown: (key: string) => boolean
): string[] {
  const added: string[] = [];
  let hubSize = hub.size;

  for (const topic of asked.slice(0, MAX_TOPICS_PER_MESSAGE)) {
    if (held.size + added.length >= MAX_TOPICS_PER_SOCKET) break;
    const parsed = parseTopic(topic);
    if (!parsed) continue;
    const name = topic as string;
    if (held.has(name) || added.includes(name)) continue;
    if (parsed.key && !isKnown(parsed.key)) continue;
    if (!hub.has(name)) {
      if (hubSize >= MAX_TOPICS) continue;
      hubSize += 1;
    }
    added.push(name);
  }
  return added;
}

/**
 * A long poll's query: `topics=matches@812,card:13Q6` is each topic with the seq held (none: send
 * everything), and `epoch` is the hub those seqs came from. Null when no topic is well-formed.
 */
export function parsePoll(params: URLSearchParams): { epoch: string; held: Map<string, number> } | null {
  const held = new Map<string, number>();
  for (const item of (params.get('topics') ?? '').split(',').slice(0, MAX_TOPICS_PER_SOCKET)) {
    const [topic, seq = '0', extra] = item.split('@');
    if (parseTopic(topic) && extra === undefined && /^\d{1,15}$/.test(seq)) held.set(topic, Number(seq));
  }
  return held.size ? { epoch: params.get('epoch') ?? '', held } : null;
}

/** Counts a message against the socket's window; false once it is over the rate. */
export function withinMessageRate(attachment: Attachment, now: number): boolean {
  if (now - (attachment.window ?? 0) >= MESSAGE_WINDOW_MS) {
    attachment.window = now;
    attachment.messages = 0;
  }
  attachment.messages = (attachment.messages ?? 0) + 1;
  return attachment.messages <= MAX_MESSAGES_PER_WINDOW;
}

export const isIdle = (attachment: Attachment | null, now: number): boolean =>
  !attachment?.topics?.length && now - (attachment?.at ?? 0) >= IDLE_SOCKET_MS;
