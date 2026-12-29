import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Match } from '../types';
import { readPushMessage, safePath } from '../lib/pushMessage';
import { pushSends, pushWants, sameKey } from '../lib/push';
import type { Follows } from '../lib/follows';

const team = (id: string) => ({ id, name: id, shortName: id, logo: null });
const follows = (over: Partial<Follows> = {}): Follows => ({ teams: [], players: [], series: [], ...over }) as Follows;
const ON = { on: true, off: [] };
const match = (home: string, away: string, series = 'S9') =>
  ({ homeTeam: { id: home }, awayTeam: { id: away }, series: { id: series } }) as unknown as Match;

describe('push message', () => {
  it('reads what the Worker sends', () => {
    const sent = { title: 'Wicket: IND 95/5', body: 'IND vs AUS · 19.3 ov', href: '/matches/M1', tag: 'wkt:M1' };
    assert.deepEqual(readPushMessage(JSON.stringify(sent)), sent);
  });
  it('always has something to show', () => {
    for (const bad of [undefined, '', 'plain', 'null', '7', '{"title":3}']) {
      const m = readPushMessage(bad);
      assert.ok(m.title && m.body, String(bad));
      assert.equal(m.href, '/');
    }
  });
  it('opens only this site', () => {
    assert.equal(safePath('/matches/M1?tab=live'), '/matches/M1?tab=live');
    for (const bad of ['//evil.test', '/\\evil.test', 'https://evil.test', 'javascript:alert(1)', '/\t/evil.test', '/\n/evil.test', '', null, 7]) assert.equal(safePath(bad), '/', String(bad));
  });
});

describe('what the Worker is asked to hold', () => {
  const two = follows({ teams: [team('B'), team('A')], series: [{ id: 'S1', name: 'S1' }], players: [{ id: 'P', name: 'P' }] });
  it('is teams, series and the moments it can send, never players', () => {
    assert.deepEqual(pushWants(true, two, ON), { teams: ['B', 'A'], series: ['S1'], moments: ['start', 'wicket', 'result'] });
    assert.deepEqual(pushWants(true, two, { on: true, off: ['wicket', 'chase'] })?.moments, ['start', 'result']);
  });
  it('asks for everything followed: what is kept is the Worker’s to say', () => {
    const many = follows({ teams: Array.from({ length: 70 }, (_, i) => team(`T${i}`)), series: [{ id: 'a-b', name: 'a-b' }] });
    const wants = pushWants(true, many, ON)!;
    assert.deepEqual([wants.teams.length, wants.series], [70, ['a-b']]);
  });
  it('is nothing when switched off, muted, or with nothing to send', () => {
    assert.equal(pushWants(false, two, ON), null);
    assert.equal(pushWants(true, two, { on: false, off: [] }), null);
    assert.equal(pushWants(true, two, { on: true, off: ['start', 'wicket', 'result'] }), null);
    assert.equal(pushWants(true, follows({ players: [{ id: 'P', name: 'P' }] }), ON), null);
  });
});

describe('an open tab beside push', () => {
  const kept = { teams: ['A'], series: ['S1'], moments: ['start' as const, 'wicket' as const] };
  const sent = { endpoint: 'e', asked: { ...kept, teams: ['A', 'X'] }, wants: kept };
  it('leaves to the Worker only what the Worker kept', () => {
    assert.equal(pushSends({ sent }, 'WICKET', match('X', 'B')), false, 'asked for, not kept');
    assert.equal(pushSends({ sent }, 'WICKET', match('A', 'B')), true);
    assert.equal(pushSends({ sent }, 'WICKET', match('C', 'D', 'S1')), true);
    assert.equal(pushSends({ sent }, 'SIX', match('A', 'B')), false);
    assert.equal(pushSends({ sent }, 'RESULT', match('A', 'B')), false);
    assert.equal(pushSends({ sent }, 'WICKET', match('C', 'B')), false, 'followed since, not yet accepted');
    assert.equal(pushSends({ sent: null }, 'WICKET', match('A', 'B')), false);
  });
});

it('a subscription made for another key is told apart', () => {
  const key = Buffer.from([1, 2, 3, 250]).toString('base64url');
  assert.equal(sameKey(new Uint8Array([1, 2, 3, 250]).buffer, key), true);
  assert.equal(sameKey(new Uint8Array([1, 2, 3, 251]).buffer, key), false);
  assert.equal(sameKey(null, key), false);
});
