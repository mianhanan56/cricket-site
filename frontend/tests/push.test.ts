import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Match } from '../types';
import { readPushMessage, safePath } from '../lib/pushMessage';
import { pushSends, pushWants, sameKey } from '../lib/push';
import type { Follows } from '../lib/follows';
import type { Automation, TriggerKind } from '../lib/automations';

const team = (id: string) => ({ id, name: id, shortName: id, logo: null });
const follows = (over: Partial<Follows> = {}): Follows => ({ teams: [], players: [], series: [], ...over }) as Follows;
const ON = { on: true, off: [] };
const match = (home: string, away: string, series = 'S9', id = 'M9') =>
  ({ id, homeTeam: { id: home }, awayTeam: { id: away }, series: { id: series } }) as unknown as Match;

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

const ALL = ['start', 'wicket', 'result', 'team', 'fifty', 'hundred'];
const alert = (triggers: TriggerKind[], scope: Automation['scope'], over: Partial<Automation> = {}): Automation =>
  ({ id: 'a', triggers, scope, action: { inApp: true, system: true }, enabled: true, createdAt: 0, fired: 0, lastFiredAt: null, ...over });

describe('what the Worker is asked to hold', () => {
  const two = follows({ teams: [team('B'), team('A')], series: [{ id: 'S1', name: 'S1' }], players: [{ id: 'P', name: 'Pat' }] });
  it('is the moments it can send for each team, series and player followed', () => {
    assert.deepEqual(pushWants(true, two, ON, []), { 't:B': ALL, 't:A': ALL, 's:S1': ALL, 'p:P': ['fifty', 'hundred'] });
    assert.deepEqual(pushWants(true, two, { on: true, off: ['wicket', 'chase', 'milestone'] }, [])?.['t:A'], ['start', 'result', 'team']);
  });
  it('adds the alerts with browser notifications on, where each says', () => {
    const own = [
      alert(['WICKET', 'SIX', 'CLOSE_CHASE'], { kind: 'ANY' }),
      alert(['TEAM_MILESTONE', 'WICKET', 'RESULT'], { kind: 'MATCH', picks: [{ id: 'M1', name: 'A vs B' }] }),
      alert(['FIFTY'], { kind: 'PLAYER', picks: [{ id: 'P2', name: 'Sam' }, { id: 'Old Name', name: 'Old Name' }] }),
      alert(['RESULT'], { kind: 'SERIES', picks: [{ id: 'S2', name: 'Cup' }] }, { action: { inApp: true, system: false } }),
      alert(['RESULT'], { kind: 'TEAM', picks: [{ id: 'T3', name: 'T3' }] }, { enabled: false }),
    ];
    assert.deepEqual(pushWants(true, follows(), ON, own), { '*': ['wicket'], 'm:M1': ['result', 'team'], 'p:P2': ['fifty'] });
  });
  it('asks for everything: what is kept is the Worker’s to say', () => {
    const many = follows({ teams: Array.from({ length: 120 }, (_, i) => team(`T${i}`)) });
    assert.equal(Object.keys(pushWants(true, many, ON, [])!).length, 120);
  });
  it('is nothing when switched off, or with nothing it can send', () => {
    assert.equal(pushWants(false, two, ON, []), null);
    assert.equal(pushWants(true, two, { on: false, off: [] }, []), null);
    assert.equal(pushWants(true, follows(), ON, [alert(['SIX', 'STOPPAGE'], { kind: 'ANY' })]), null);
  });
});

describe('an open tab beside push', () => {
  const kept = { 't:A': ['start', 'wicket'], 's:S1': ['wicket'], 'm:M7': ['team'], 'p:P1': ['fifty'] };
  const sent = { endpoint: 'e', asked: { ...kept, 't:X': ['wicket'] }, wants: kept };
  const at = (trigger: TriggerKind, playerId?: string) => ({ trigger, playerId });
  it('leaves to the Worker only what the Worker kept', () => {
    assert.equal(pushSends({ sent }, at('WICKET'), match('X', 'B')), false, 'asked for, not kept');
    assert.equal(pushSends({ sent }, at('WICKET'), match('A', 'B')), true);
    assert.equal(pushSends({ sent }, at('WICKET'), match('C', 'D', 'S1')), true);
    assert.equal(pushSends({ sent }, at('TEAM_MILESTONE'), match('C', 'D', 'S9', 'M7')), true);
    assert.equal(pushSends({ sent }, at('FIFTY', 'P1'), match('C', 'D')), true);
    assert.equal(pushSends({ sent }, at('FIFTY', 'P2'), match('C', 'D')), false);
    assert.equal(pushSends({ sent }, at('SIX'), match('A', 'B')), false);
    assert.equal(pushSends({ sent }, at('RESULT'), match('A', 'B')), false);
    assert.equal(pushSends({ sent: { ...sent, wants: { '*': ['result'] } } }, at('RESULT'), match('Q', 'R')), true);
    assert.equal(pushSends({ sent: null }, at('WICKET'), match('A', 'B')), false);
  });
});

it('a subscription made for another key is told apart', () => {
  const key = Buffer.from([1, 2, 3, 250]).toString('base64url');
  assert.equal(sameKey(new Uint8Array([1, 2, 3, 250]).buffer, key), true);
  assert.equal(sameKey(new Uint8Array([1, 2, 3, 251]).buffer, key), false);
  assert.equal(sameKey(null, key), false);
});
