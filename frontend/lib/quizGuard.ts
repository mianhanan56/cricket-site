// Limits on how often the quiz route may start a model call. Pure, so they are tested without Next.

/** A match whose quiz failed is not tried again until the next window. */
export const RETRY_WINDOW_MS = 15 * 60_000;

export const retryWindow = (now: number): number => Math.floor(now / RETRY_WINDOW_MS);

export interface Budget {
  /** Takes one from the window's allowance; false when it is spent. */
  spend(now: number): boolean;
}

export function createBudget(max: number, windowMs: number): Budget {
  let start = 0;
  let used = 0;
  return {
    spend(now) {
      if (now - start >= windowMs) {
        start = now;
        used = 0;
      }
      if (used >= max) return false;
      used += 1;
      return true;
    },
  };
}

export interface ReaderBudget {
  /** Takes one from this reader's allowance; false when it is spent. */
  spend(reader: string, now: number): boolean;
  left(reader: string, now: number): boolean;
}

/** The same, for each reader on their own, so one can't use up everyone's. */
export function createReaderBudget(max: number, windowMs: number): ReaderBudget {
  let start = 0;
  const used = new Map<string, number>();
  const left = (reader: string, now: number) => {
    if (now - start >= windowMs) {
      start = now;
      used.clear();
    }
    return (used.get(reader) ?? 0) < max;
  };
  return {
    left,
    spend(reader, now) {
      if (!left(reader, now)) return false;
      used.set(reader, (used.get(reader) ?? 0) + 1);
      return true;
    },
  };
}
