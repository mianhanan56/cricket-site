import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  allRankingsQueries,
  rankingsMeta,
  rankingsPath,
  readRankingsQuery,
  RANKINGS_DEFAULTS,
  type RankingsQuery,
} from '../lib/rankingsPages';

test('default list is the bare /rankings URL', () => {
  assert.equal(rankingsPath(RANKINGS_DEFAULTS), '/rankings');
});

test('team lists drop the category that does not apply to them', () => {
  assert.equal(
    rankingsPath({ group: 'teams', format: 't20i', gender: 'women', category: 'bowling' }),
    '/rankings?group=teams&format=t20i&gender=women'
  );
});

test('every published list has its own URL and title, and no women’s Test list', () => {
  const all = allRankingsQueries();
  assert.equal(all.length, 20);
  assert.equal(new Set(all.map(rankingsPath)).size, 20);
  assert.equal(new Set(all.map((q) => rankingsMeta(q).title)).size, 20);
  assert.ok(!all.some((q) => q.gender === 'women' && q.format === 'test'));
});

test('titles name the list', () => {
  assert.equal(
    rankingsMeta({ group: 'players', format: 'odi', gender: 'men', category: 'all-rounder' }).title,
    "ICC Men's ODI All-rounder Rankings"
  );
});

test('a URL\'s list: unknown values take the default, any case is read, women\'s Tests are ODI', () => {
  assert.deepEqual(readRankingsQuery({ group: 'junk', format: 'T20I' }), { ...RANKINGS_DEFAULTS, format: 't20i' });
  assert.deepEqual(readRankingsQuery({ gender: 'women', format: 'test' }), { ...RANKINGS_DEFAULTS, gender: 'women' });
});

interface Rule {
  has: { key: string; value: string }[];
  missing: { key: string }[];
  destination: string;
}

test('every list URL is rewritten to its own cached page, and the default to none', async () => {
  const config = createRequire(import.meta.url)('../next.config.js');
  const rules: Rule[] = (await config.rewrites()).beforeFiles;
  const viewOf = (q: RankingsQuery) => `/rankings/view/${q.group}/${q.format}/${q.gender}/${q.category}`;
  for (const query of allRankingsQueries()) {
    const url = new URL(rankingsPath(query), 'https://x');
    const hits = rules.filter(
      (r) =>
        r.has.every((h) => new RegExp(`^${h.value}$`).test(url.searchParams.get(h.key) ?? '')) &&
        r.missing.every((m) => !url.searchParams.has(m.key))
    );
    if (url.search === '') {
      assert.equal(hits.length, 0);
      continue;
    }
    assert.equal(hits.length, 1, url.href);
    const dest = hits[0].destination.replace(/:(\w+)/g, (_, key: string) => url.searchParams.get(key) ?? '');
    assert.equal(dest, viewOf({ ...query, category: query.group === 'teams' ? RANKINGS_DEFAULTS.category : query.category }));
  }
});
