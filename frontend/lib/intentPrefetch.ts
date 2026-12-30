/**
 * Spread on a `<Link>` in a list, a menu or the footer: no prefetch on sight — each was a
 * request on every page — but `IntentPrefetch` warms it on hover, touch or focus.
 */
export const ON_INTENT = { prefetch: false, 'data-prefetch': 'intent' } as const;
