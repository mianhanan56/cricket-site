import { AsyncLocalStorage } from 'node:async_hooks';
import { NextResponse, type NextRequest } from 'next/server';
import { unstable_cache } from 'next/cache';
import type { Match, MatchQuiz } from '@/types';
import { getApiFixtureRange, getApiMatch, getApiScorecard } from '@/lib/api';
import { geminiConfigured, geminiJson } from '@/lib/gemini';
import { quizKind } from '@/lib/quiz';
import { clientIp } from '@/lib/clientIp';
import { createBudget, createReaderBudget, retryWindow } from '@/lib/quizGuard';
import { QUIZ_SCHEMA, QUIZ_SYSTEM, checkQuiz, lastMatches, matchSheet, quizCast, quizPrompt, quizzable, toQuiz, warmupQuiz } from '@/lib/quizGen';

export const maxDuration = 60;

// A finished card never changes, so each match costs one model call — whether its quiz is
// asked on its own page or as another fixture's warm-up. A failed generation throws, and
// unstable_cache keeps nothing — the next reader tries again.
const QUIZ_TTL = 60 * 60 * 24 * 30;

// Generations one instance may start in an hour. A day's results need a handful; the hard
// ceiling is the quota on the key itself.
const budget = createBudget(40, 60 * 60_000);
// Of those, one address's share. Loose enough for a mobile network: a quiz someone else started is free.
const readerBudget = createReaderBudget(8, 60 * 60_000);
/** Who is asking. Not an argument of the cached call, or every reader would get a copy of their own. */
const asking = new AsyncLocalStorage<string>();

/** No model call was made: the match failed earlier this window, or the budget is spent. */
class QuizHeld extends Error {}
/** Held for this reader alone. */
class ShareSpent extends QuizHeld {}

const cachedQuiz = unstable_cache(
  async (id: string): Promise<MatchQuiz> => {
    const now = Date.now();
    if (!readerBudget.spend(asking.getStore() ?? 'unknown', now)) throw new ShareSpent("reader's share spent");
    if (!budget.spend(now)) throw new QuizHeld('generation budget spent');
    const match = await getApiMatch(id, { revalidate: 300 });
    if (!match) throw new Error('match not found');
    const innings = await getApiScorecard(id, { status: match.status, ballsPerOver: match.ballsPerOver, revalidate: 300 });
    if (!quizzable(match, innings)) throw new Error('match not quizzable');
    const sheet = matchSheet(match, innings);
    const raw = await geminiJson({ system: QUIZ_SYSTEM, prompt: quizPrompt(sheet), schema: QUIZ_SCHEMA });
    return toQuiz(match, checkQuiz(raw, sheet, quizCast(match, innings)));
  },
  // v4: quizzes carry their match label. v3: options fitted to the question (2–4).
  ['match-quiz-v4'],
  { revalidate: QUIZ_TTL }
);

// A failure is remembered for the rest of its window, shared by every instance, so a match that
// can't be quizzed costs one attempt a window, not one a request. unstable_cache keeps nothing
// when its function throws, so a read never writes: it only returns while a failure is recorded.
const recording = new Set<string>();
const failure = unstable_cache(
  async (id: string, window: number): Promise<true> => {
    if (!recording.has(`${id}:${window}`)) throw new Error('no failure held');
    return true;
  },
  ['match-quiz-failed-v1'],
  { revalidate: QUIZ_TTL }
);

const failedThisWindow = (id: string, window: number): Promise<boolean> => failure(id, window).catch(() => false);

async function holdFailure(id: string, window: number): Promise<void> {
  const key = `${id}:${window}`;
  recording.add(key);
  await failure(id, window)
    .catch(() => undefined)
    .finally(() => recording.delete(key));
}

const warn = (id: string, err: unknown) => console.warn('quiz', id, err instanceof Error ? err.message : err);

async function generate(id: string): Promise<MatchQuiz> {
  const window = retryWindow(Date.now());
  if (await failedThisWindow(id, window)) throw new QuizHeld('failed earlier this window');
  try {
    return await cachedQuiz(id);
  } catch (err) {
    if (err instanceof QuizHeld) throw err;
    warn(id, err);
    await holdFailure(id, window);
    throw new QuizHeld('generation failed');
  }
}

// unstable_cache doesn't merge concurrent misses: when a result lands, every open page asks at
// once. One generation per match per instance.
const inFlight = new Map<string, Promise<MatchQuiz>>();
function quizFor(id: string, reader: string): Promise<MatchQuiz> {
  const open = inFlight.get(id);
  if (open) {
    return open.catch((err) => {
      // The starter's share ran out, not this reader's.
      if (err instanceof ShareSpent) return quizFor(id, reader);
      throw err;
    });
  }
  const run = asking.run(reader, () => generate(id));
  // Can only end in a saved quiz or a refusal meant for this reader, so nobody else may join it.
  if (!readerBudget.left(reader, Date.now())) return run;
  const pending = run.finally(() => inFlight.delete(id));
  inFlight.set(id, pending);
  return pending;
}

/** `partial`: a source was left out for this reader alone, so the answer is not everyone's. */
async function warmupFor(match: Match, reader: string): Promise<{ quiz: MatchQuiz | null; partial: boolean }> {
  // Only finished games before this one count, so the corpus's forward pages are never needed.
  const sources = lastMatches(match, await getApiFixtureRange({ forward: 0 }));
  let partial = false;
  const quizzes = await Promise.all(
    sources.map((s) =>
      quizFor(s.matchKey, reader).catch((err) => {
        partial ||= err instanceof ShareSpent;
        return null;
      })
    )
  );
  const found = quizzes.filter((q): q is MatchQuiz => Boolean(q));
  return { quiz: found.length ? warmupQuiz(match.id, found) : null, partial };
}

const nothing = (status: number) =>
  new NextResponse(null, { status, headers: { 'cache-control': 'no-store' } });

export async function GET(req: NextRequest) {
  const { search, searchParams } = req.nextUrl;
  const id = searchParams.get('match') ?? '';
  if (!/^[A-Za-z0-9]{1,16}$/.test(id)) return nothing(400);
  // The CDN keeps a copy per URL, so an extra param would be a way around it.
  if (search !== `?match=${id}`) return nothing(400);
  if (!geminiConfigured()) return nothing(404);

  // Decided outside the cache so a match that isn't ready never stores a miss for a month.
  const match = await getApiMatch(id, { revalidate: 60 }).catch(() => null);
  const kind = match ? quizKind(match, Date.now()) : null;
  if (!match || !kind) return nothing(404);

  const reader = clientIp(req.headers) ?? 'unknown';
  try {
    const { quiz, partial } = kind === 'result' ? { quiz: await quizFor(id, reader), partial: false } : await warmupFor(match, reader);
    if (!quiz) return nothing(404);
    // A warm-up gives way to the match's own quiz at the result, so it is only held briefly.
    const maxAge = partial ? 'no-store' : kind === 'result' ? 'public, s-maxage=86400, stale-while-revalidate=604800' : 'public, s-maxage=300';
    return NextResponse.json(quiz, { headers: { 'cache-control': maxAge } });
  } catch (err) {
    if (!(err instanceof QuizHeld)) warn(id, err);
    return nothing(503);
  }
}
