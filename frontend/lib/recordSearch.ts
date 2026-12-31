// Turns a query like "most sixes t20i", "pakistan runs" or "most wickets 2019" into record pages.
import type { RecordYears } from './api/records';
import {
  formatOffered,
  hasAllTime,
  hasRecords,
  periodLabel,
  RECORD_FORMATS,
  RECORD_KINDS,
  RECORD_TEAMS,
  recordsPath,
  recordsTitle,
  type RecordFormatSpec,
  type RecordKindSpec,
  type RecordTeam,
} from './records';
import type { SearchEntity } from './searchIndex';

export type { RecordYears };

const KIND_WORDS: Record<string, string[]> = {
  'most-runs': ['runs', 'batting', 'batters', 'batsman', 'batsmen'],
  'most-wickets': ['wickets', 'wkts', 'bowling', 'bowlers', 'takers'],
  'most-hundreds': ['hundreds', '100s', 'centuries', 'century', 'tons'],
  'most-fifties': ['fifties', 'fifty', '50s'],
  'most-sixes': ['sixes', '6s'],
  'most-fours': ['fours', '4s', 'boundaries'],
  // Only from the phrases below: "score" and "best" alone mean too much else.
  'highest-scores': ['#highest'],
  'best-bowling': ['#best'],
};

const FORMAT_WORDS: Record<string, string[]> = {
  test: ['tests'],
  odi: ['odis'],
  t20i: ['t20is'],
  t20: ['t20s', 'twenty20'],
};

// Names of more than one word, folded before the query is split. A format named inside one
// ("highest test score") is kept.
const FORMAT = '(?:(tests?|odis?|t20i?s?) )?';
const PHRASES: Array<[RegExp, string]> = [
  [/\btest match(es)?\b/g, 'tests'],
  [/\bone[\s-]day(s|ers?)?( internationals?)?\b/g, 'odis'],
  [/\bhalf[\s-]+c[a-z]*/g, 'fifties'],
  [/\b(run[\s-])?scorers?\b/g, 'runs'],
  [new RegExp(`\\bmost ${FORMAT}runs in (?:an |one |a single )?innings\\b`, 'g'), '$1 #highest'],
  [new RegExp(`\\bmost ${FORMAT}wickets in (?:an |one |a single )?innings\\b`, 'g'), '$1 #best'],
  [new RegExp(`\\b(?:highest|high|top|best|biggest) (?:individual )?${FORMAT}(?:individual )?(?:scores?|innings)\\b`, 'g'), '$1 #highest'],
  // From "best bo", so the list is there while the rest is typed.
  [new RegExp(`\\bbest ${FORMAT}bo[a-z]*(?: fig[a-z]*)?`, 'g'), '$1 #best'],
  [/\b(bowling|best) figures?\b/g, '#best'],
];

const RECORD_WORDS = ['most', 'record', 'records', 'highest'];
const FILLER = [
  'a', 'an', 'in', 'by', 'for', 'of', 'the', 'all', 'time', 'all-time', 'top', 'leading',
  'international', 'internationals', 'cricket', 'player', 'players', 'innings', 'individual',
  // First halves of the phrases above, until the rest is typed.
  'one', 'half',
];
// Phrase words part-typed: "test mat", "one da", "run scor", "wicket ta".
const UNFINISHED = [...FILLER, 'day', 'match', 'scorer', 'takers', 'figures'];

const PARTIAL_YEAR = /^(1[89]?|20?|(18|19|20)\d)$/;

/** Every slug with a word the term is, or starts once it has `min` letters. */
const slugsOf = (words: Record<string, string[]>, term: string, min: number) =>
  Object.keys(words).filter((slug) => words[slug].some((w) => w === term || (term.length >= min && w.startsWith(term))));

const isShortName = (term: string) => RECORD_TEAMS.some((t) => t.shortName.toLowerCase() === term);

const isTeam = (team: RecordTeam, terms: string[]) =>
  terms.every((t) => t === team.shortName.toLowerCase() || team.name.toLowerCase().split(' ').some((w) => w.startsWith(t)));

/** Record lists a query asks for. Needs a record word ("runs", "most"), so a team or player name alone finds none. */
export function searchRecords(query: string, years: RecordYears | null | undefined, limit = 8): SearchEntity[] {
  const folded = PHRASES.reduce((q, [from, to]) => q.replace(from, to), query.trim().toLowerCase());
  const terms = folded.split(/\s+/).filter(Boolean);
  const kinds = new Set<string>();
  const formats = new Set<string>();
  const names: string[] = [];
  let year: number | null = null;
  let asked = false;

  terms.forEach((term, i) => {
    // The word still being typed: it may narrow the list, never empty it.
    const typing = i > 0 && i === terms.length - 1;
    if (RECORD_WORDS.includes(term)) {
      asked = true;
      return;
    }
    if (FILLER.includes(term)) return;
    if (/^(18|19|20)\d\d$/.test(term)) {
      year = Number(term);
      return;
    }
    if (typing && (term.length === 1 || PARTIAL_YEAR.test(term))) return;
    if (isShortName(term)) {
      names.push(term);
      return;
    }
    // Two letters are enough once a word before them set the scene ("pakistan ru"), not alone ("ru").
    const asKinds = slugsOf(KIND_WORDS, term, typing && !kinds.size ? 2 : 3);
    const asFormats = asKinds.length ? [] : slugsOf(FORMAT_WORDS, term, 2);
    if (asKinds.length || asFormats.length) {
      asKinds.forEach((k) => kinds.add(k));
      asFormats.forEach((f) => formats.add(f));
      return;
    }
    if (typing && UNFINISHED.some((w) => w !== term && w.startsWith(term))) return;
    names.push(term);
  });
  if (!asked && !kinds.size) return [];

  const teams = names.length ? RECORD_TEAMS.filter((t) => isTeam(t, names)) : [null];
  const out: SearchEntity[] = [];
  const add = (kind: RecordKindSpec, format: RecordFormatSpec, team: RecordTeam | null) => {
    if (team && (kind.yearOnly || !hasRecords(team, format.slug))) return;
    if (!formatOffered(years, format.format)) return;
    // Teams have no year lists: "pakistan runs 2019" gets the all-time one, and says so.
    const newest = kind.yearOnly || !hasAllTime(years, format.format) ? years?.[format.format]?.[0] : undefined;
    const period = team ? 'all-time' : year ?? newest ?? 'all-time';
    if ((kind.yearOnly || !hasAllTime(years, format.format)) && period === 'all-time') return;
    if (period !== 'all-time' && !years?.[format.format]?.includes(period)) return;
    const href = recordsPath(format.slug, kind.slug, period, team?.slug);
    out.push({
      type: 'record',
      id: href,
      label: recordsTitle(kind, format, period, team),
      // Repeats the label's end, which a phone cuts off.
      sub: `${format.format === 'all' ? 'All formats' : format.tab} · ${periodLabel(period)}`,
      href,
      hay: '',
    });
  };
  const askedKinds = RECORD_KINDS.filter((k) => !kinds.size || kinds.has(k.slug));
  // Neither named: one row per kind beats every format of the first.
  const askedFormats = RECORD_FORMATS.filter((f) => (formats.size ? formats.has(f.slug) : kinds.size > 0 || f.slug === 'all'));
  for (const team of teams) for (const kind of askedKinds) for (const format of askedFormats) add(kind, format, team);
  return out.slice(0, limit);
}
