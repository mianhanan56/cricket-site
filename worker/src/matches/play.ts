import type { Match } from '../shared';
import { scoreSignature } from './notes';

// The upstream can leave a match LIVE through a stoppage it never reports: past this with its score still, play is off.
const IN_PLAY_MS = 10 * 60_000;

interface Seen {
  score: string;
  movedAt: number;
}

export type KeptPlay = Array<[string, Seen]>;

/** Whether any match is being played: LIVE, not on a break, its score moved lately. */
export class PlayWatch {
  private seen = new Map<string, Seen>();
  private kept = '[]';

  look(matches: Match[], now: number): void {
    const next = new Map<string, Seen>();
    for (const m of matches) {
      if (m.status !== 'LIVE' || m.note?.paused) continue;
      const score = scoreSignature(m);
      const last = this.seen.get(m.id);
      next.set(m.id, last?.score === score ? last : { score, movedAt: now });
    }
    this.seen = next;
  }

  inPlay(now: number): boolean {
    return [...this.seen.values()].some((s) => now - s.movedAt < IN_PLAY_MS);
  }

  restore(kept: KeptPlay | undefined): void {
    if (!kept || this.seen.size) return;
    this.seen = new Map(kept);
    this.kept = JSON.stringify(kept);
  }

  /** The matches left LIVE with nothing bowled, when they change: a restarted hub would take each for one in play. */
  toKeep(now: number): KeptPlay | null {
    const still = [...this.seen].filter(([, s]) => now - s.movedAt >= IN_PLAY_MS).sort(([a], [b]) => (a < b ? -1 : 1));
    const text = JSON.stringify(still);
    if (text === this.kept) return null;
    this.kept = text;
    return still;
  }
}
