// What a push alert carries, read by the service worker (worker/index.ts). No imports: it is
// bundled on its own, away from the app.

export interface PushMessage {
  title: string;
  body: string;
  href: string;
  tag?: string;
}

/** A path on this site, or the home page: `//host` and `/\host` are other sites, and browsers drop tabs and line breaks. */
export const safePath = (raw: unknown): string => (typeof raw === 'string' && /^\/(?![/\\\s])/.test(raw) ? raw : '/');

/** Always something to show: a browser takes the subscription away from a site that stays silent. */
export function readPushMessage(text: string | undefined): PushMessage {
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    if (typeof parsed === 'object' && parsed !== null) raw = parsed as Record<string, unknown>;
  } catch {
    // Shown as the plain notice below.
  }
  const words = (v: unknown) => (typeof v === 'string' ? v : '');
  return {
    title: words(raw.title) || 'PulseCrease',
    body: words(raw.body) || (words(raw.title) ? '' : 'There’s news from a match you follow.'),
    href: safePath(raw.href),
    ...(words(raw.tag) ? { tag: words(raw.tag) } : null),
  };
}
