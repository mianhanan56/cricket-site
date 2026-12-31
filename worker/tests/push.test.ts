import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index';
import { detect, detectBatters, wording, type Seen } from '../src/push/detect';
import type { RawMatch as ListMatch } from '../src/matches/decode';
import { encrypt, fromBase64Url, parseVapid, toBase64Url, Vapid } from '../src/push/encrypt';
import { CARDS_PER_LOOK, CHANGES_PER_ADDRESS, CHANGES_PER_BROWSER, CHANGES_PER_DAY, JOINS_PER_ADDRESS, MAX_SUBSCRIBERS, pace, PushHub, SENDS_PER_RUN } from '../src/push/hub';
import { accepted, MAX_WANTS, readEndpoint, readSignUp, type SignUp } from '../src/push/rules';
import { Sql } from './stubs/sql';

const NOW = Date.UTC(2026, 11, 28, 10);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NAMES = { team1: 'IND', team2: 'AUS', series: 'Border-Gavaskar Trophy' };
console.warn = () => {};
console.info = () => {};

// ---------------------------------------------------------------- Encryption

// RFC 8291, section 5 and appendix A.
const RFC = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  ourPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  ourPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  message:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const jwk = (pub: string, d?: string) => {
  const p = fromBase64Url(pub);
  return { kty: 'EC', crv: 'P-256', x: toBase64Url(p.slice(1, 33)), y: toBase64Url(p.slice(33)), ...(d ? { d } : null) };
};

test("a message matches the standard's own worked example, byte for byte", async () => {
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const keys = {
    publicKey: await crypto.subtle.importKey('jwk', jwk(RFC.ourPublic), curve, true, []),
    privateKey: await crypto.subtle.importKey('jwk', jwk(RFC.ourPublic, RFC.ourPrivate), curve, true, ['deriveBits']),
  } as CryptoKeyPair;
  const body = await encrypt(RFC, 'When I grow up, I want to be a watermelon', { salt: fromBase64Url(RFC.salt), keys });
  assert.equal(toBase64Url(body), RFC.message);
});

async function newKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { d } = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as { d: string };
  const raw = (await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer;
  return { text: `${toBase64Url(raw)}.${d}`, publicKey: pair.publicKey };
}

test('the sender signature verifies, names the push service, and is made once for many messages', async () => {
  const { text, publicKey } = await newKey();
  const vapid = new Vapid(parseVapid(text)!, 'https://example.test');
  const header = await vapid.authorization('https://fcm.googleapis.com/fcm/send/abc', NOW);
  const [, token, key] = /^vapid t=(.+), k=(.+)$/.exec(header)!;
  assert.equal(key, text.split('.')[0]);
  const [head, claims, signature] = token.split('.');
  const read = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
  assert.deepEqual(read(claims), { aud: 'https://fcm.googleapis.com', exp: NOW / 1000 + 12 * 3600, sub: 'https://example.test' });
  const signed = new TextEncoder().encode(`${head}.${claims}`);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, fromBase64Url(signature), signed));

  assert.equal(await vapid.authorization('https://fcm.googleapis.com/fcm/send/other', NOW + MINUTE), header);
  assert.notEqual(await vapid.authorization('https://web.push.apple.com/x', NOW), header);
});

test('a missing or malformed key pair reads as none', async () => {
  for (const bad of [undefined, '', 'abc', 'a.b', `${(await newKey()).text}.x`]) assert.equal(parseVapid(bad), null);
});

// ---------------------------------------------------------------- Sign-up rules

const KEYS = { p256dh: RFC.p256dh, auth: RFC.auth };
const endpoint = (n: number | string = 1) => `https://fcm.googleapis.com/fcm/send/${n}`;
const MOMENTS = ['start', 'wicket', 'result'];
/** As the site asks: the same moments for each team and series, unless `wants` is given whole. */
const signUp = ({ teams = ['T1'], series = [] as string[], moments = MOMENTS, ...over }: { teams?: string[]; series?: string[]; moments?: string[]; [k: string]: unknown } = {}) => ({
  endpoint: endpoint(),
  keys: KEYS,
  wants: Object.fromEntries([...teams.map((t) => [`t:${t}`, moments]), ...series.map((x) => [`s:${x}`, moments])]),
  ...over,
});
const stored = (wants: Record<string, number>) => JSON.stringify(wants);

test("only the browsers' own push services are taken as an address", () => {
  for (const ok of [endpoint(), 'https://updates.push.services.mozilla.com/wpush/v2/a', 'https://web.push.apple.com/a', 'https://wns2-by3p.notify.windows.com/w/?token=a']) {
    assert.equal(readEndpoint(ok), ok);
  }
  for (const bad of [
    'http://fcm.googleapis.com/a', 'https://fcm.googleapis.com:8443/a', 'https://user@fcm.googleapis.com/a',
    'https://fcm.googleapis.com.evil.test/a', 'https://evilpush.apple.com/a', 'https://localhost/a', 'https://10.0.0.1/a', 'nope', 7, `${endpoint()}${'x'.repeat(1100)}`,
    // One address spelled another way would take a second place.
    `${endpoint()}#1`, `${endpoint()}#`, `${endpoint()}?a`, `${endpoint()}?`, 'https://fcm.googleapis.com/fcm/send/%31', 'https://fcm.googleapis.com/fcm//send/1', 'https://db5p.notify.windows.com/w/?token=a&b=1',
    'https://db5p.notify.windows.com/w/?token=a/b', 'https://db5p.notify.windows.com/w/?token=%41b', 'https://db5p.notify.windows.com/w/?&token=a',
  ]) assert.equal(readEndpoint(bad), null, String(bad));
  assert.equal(readEndpoint('https://db5p.notify.windows.com/w/?token=a%2fb%3d'), 'https://db5p.notify.windows.com/w/?token=a%2Fb%3D');
});

test('a sign-up needs real keys and wants the moments we send, where it says', () => {
  const wants = { 't:Z': ['wicket', 'constructor', 'chase'], '*': ['result'], 'm:M1': ['team'], 's:B': ['fifty', 'hundred'], 'p:P1': ['wicket', 'hundred'] };
  assert.deepEqual(readSignUp(signUp({ wants })), {
    endpoint: endpoint(), ...KEYS, wants: { '*': 4, 'm:M1': 8, 'p:P1': 32, 's:B': 48, 't:Z': 2 },
  });
  assert.deepEqual((readSignUp(signUp({ wants: {} })) as SignUp).wants, {}, 'nothing wanted is a sign-up that ends');
  for (const bad of [
    null, 'x', {}, signUp({ wants: undefined }), signUp({ wants: ['t:T1'] }),
    signUp({ keys: { ...KEYS, auth: 'short' } }), signUp({ keys: undefined }), signUp({ endpoint: 'https://evil.test/' }),
  ]) assert.equal(readSignUp(bad), null, JSON.stringify(bad)?.slice(0, 80));
});

test('a sign-up asking for too much keeps what is allowed, and is told what that is', () => {
  const wants = { 't:T1': ['result', 'chase', 'start'], "t:A' OR 1": ['start'], 'x:T2': ['start'], 't:': ['start'], [`t:${'x'.repeat(13)}`]: ['start'], 's:S1': 'start', 'p:P1': ['start'], '$': ['start'] };
  assert.deepEqual(accepted(readSignUp(signUp({ wants })) as SignUp), { 't:T1': ['start', 'result'] });

  const many = readSignUp(signUp({ teams: Array.from({ length: MAX_WANTS + 5 }, (_, i) => `T${i}`) })) as SignUp;
  assert.equal(Object.keys(many.wants).length, MAX_WANTS);
  assert.ok(!('t:T100' in many.wants), 'the first asked for are kept');
});

// ---------------------------------------------------------------- What counts as news

// packedState: 1 = ODI, +4 live, +8 finished; 2/6/10 the same for a Test.
const odi = (over: Partial<ListMatch> = {}): ListMatch => ({
  team1Key: 'T1', team2Key: 'T2', seriesKey: 'S1', format: 'ODI', packedState: 5, currentInnings: 1, startTime: NOW - 60 * MINUTE, ...over,
});
const learn = (m: ListMatch) => detect('M1', m, null, NOW, 0).seen;
const keys = (m: ListMatch, was: Seen | null, gap = 30 * SECOND) => detect('M1', m, was, NOW, gap).events.map((e) => e.key);

test('a match met for the first time is learned, not announced', () => {
  assert.deepEqual(detect('M1', odi({ firstInningsScore: '90/4(18.2' }), null, NOW, 0), { seen: { status: 'LIVE', wickets: [4, null, null, null], marks: [50, null, null, null] }, events: [] });
});

test('a start, a wicket and a result are each announced once', () => {
  const before = learn(odi({ packedState: 1 }));
  assert.deepEqual(keys(odi(), before), ['start:M1']);

  const four = learn(odi({ firstInningsScore: '90/4(18.2' }));
  assert.deepEqual(keys(odi({ firstInningsScore: '91/4(18.4' }), four), []);
  assert.deepEqual(keys(odi({ firstInningsScore: '91/6(19.0' }), four), ['wkt:M1:T1:1:6'], 'two at once is one alert, at the new score');

  const won = odi({ packedState: 9, statusText: 'IND won by 20 runs', firstInningsScore: '250/7(50.0', secondInningsScore: '230/10(48.1', currentInnings: 2 });
  assert.deepEqual(keys(won, four), ['result:M1'], 'the last wicket is not a second alert');
  assert.deepEqual(keys(won, learn(won)), []);
});

test('a score that is corrected, or drops out and comes back, repeats nothing', () => {
  let seen = learn(odi({ firstInningsScore: '90/4(18.2' }));
  for (const [score, expected] of [['90/5(18.3', ['wkt:M1:T1:1:5']], ['90/4(18.3', []], ['0/0(0.0', []], [undefined, []], ['92/5(19.0', []], ['93/6(19.2', ['wkt:M1:T1:1:6']]] as const) {
    const got = detect('M1', odi({ firstInningsScore: score }), seen, NOW, 30 * SECOND);
    assert.deepEqual(got.events.map((e) => e.key), expected, String(score));
    seen = got.seen;
  }
});

test('the wicket that ends an innings counts, and so does an early one in the next', () => {
  const nine = learn(odi({ firstInningsScore: '200/9(44.0' }));
  const next = odi({ firstInningsScore: '201/10(44.3', secondInningsScore: '0/0(0.0', currentInnings: 2 });
  assert.deepEqual(keys(next, nine), ['wkt:M1:T1:1:10']);
  assert.deepEqual(keys({ ...next, secondInningsScore: '4/1(0.5' }, learn(next)), ['wkt:M1:T2:1:1']);
  assert.deepEqual(keys({ ...next, secondInningsScore: '88/5(20.0' }, learn(next)), [], 'an innings that appears half played was missing, not new');
});

test('a follow-on puts the wicket on the side that is batting', () => {
  const test1 = (third: string) => odi({ format: 'Test', packedState: 6, firstInningsScore: '500/5!(120', secondInningsScore: '150/10(50.0', thirdInningsScore: third, currentInnings: 4 });
  const [event] = detect('M1', test1('30/2(9.1'), learn(test1('30/1(9.0')), NOW, 30 * SECOND).events;
  assert.equal(event.key, 'wkt:M1:T2:2:2');
  assert.deepEqual(wording(event, test1('30/2(9.1'), NAMES), { title: 'Wicket: AUS 30/2', body: 'IND vs AUS · 9.1 ov' });
});

test('the chase after a follow-on is the first side’s, and none of its wickets is missed', () => {
  const at = (inPlay: number, third: string, fourth?: string, over = {}) =>
    odi({ format: 'Test', packedState: 6, firstInningsScore: '456/10(152.5', secondInningsScore: '206/10(64.5', thirdInningsScore: third, fourthInningsScore: fourth, currentInnings: inPlay, ...over });
  let seen = learn(at(4, '330/9(115.0'));
  const got: string[] = [];
  for (const m of [at(4, '335/10(116.2'), at(5, '335/10(116.2', '0/0(0.0'), at(5, '335/10(116.2', '20/1(4.0'), at(5, '335/10(116.2', '50/2(9.0')]) {
    const found = detect('M1', m, seen, NOW, 30 * SECOND);
    got.push(...found.events.map((e) => `${e.key} ${wording(e, m, NAMES).title}`));
    seen = found.seen;
  }
  assert.deepEqual(got, ['wkt:M1:T2:2:10 Wicket: AUS 335/10', 'wkt:M1:T1:2:1 Wicket: IND 20/1', 'wkt:M1:T1:2:2 Wicket: IND 50/2', 'team:M1:T1:2:50 IND reach 50']);
  const over = at(5, '335/10(116.2', '86/3(16.5', { packedState: 10, statusText: 'IND won by 7 wickets' });
  assert.equal(wording({ moment: 'result', key: 'r' }, over, NAMES).body, 'IND 456 & 86/3 · AUS 206 & 335');
});

test('a team’s 50 and 100 are announced once each, the higher when both pass at once', () => {
  let seen = learn(odi({ firstInningsScore: '40/1(8.0' }));
  const got: string[] = [];
  for (const score of ['52/1(10.0', '48/1(10.1', '55/1(10.3', '99/2(18.0', '101/2(18.2']) {
    const found = detect('M1', odi({ firstInningsScore: score }), seen, NOW, 30 * SECOND);
    got.push(...found.events.map((e) => `${e.key} ${wording(e, odi({ firstInningsScore: score }), NAMES).title}`));
    seen = found.seen;
  }
  assert.deepEqual(got, ['team:M1:T1:1:50 IND reach 50', 'wkt:M1:T1:1:2 Wicket: IND 99/2', 'team:M1:T1:1:100 IND reach 100']);
  assert.deepEqual(keys(odi({ firstInningsScore: '120/3(20' }), learn(odi({ firstInningsScore: '45/1(8' }))), ['wkt:M1:T1:1:3', 'team:M1:T1:1:100']);
  const [event] = detect('M1', odi({ firstInningsScore: '52/1(10.0' }), learn(odi({ firstInningsScore: '49/1(9.5' })), NOW, 30 * SECOND).events;
  assert.deepEqual(wording(event, odi({ firstInningsScore: '52/1(10.0' }), NAMES), { title: 'IND reach 50', body: '52/1 in 10 ov · IND vs AUS' });
});

test('a team mark is not announced for an innings that appears half played, or a match learned before marks were kept', () => {
  const first = odi({ firstInningsScore: '250/10(50.0', secondInningsScore: '0/0(0.0', currentInnings: 2 });
  assert.deepEqual(keys({ ...first, secondInningsScore: '60/0(9.0' }, learn(first)), ['team:M1:T2:1:50'], 'a new innings at no wickets down is just going well');
  assert.deepEqual(keys({ ...first, secondInningsScore: '60/3(9.0' }, learn(first)), []);
  const old: Seen = { status: 'LIVE', wickets: [1, null, null, null] };
  const found = detect('M1', odi({ firstInningsScore: '55/1(10.0' }), old, NOW, 30 * SECOND);
  assert.deepEqual([found.events, found.seen.marks], [[], [50, null, null, null]]);
});

test('a batter’s 50 and 100 come from the scorecard: the first read learns, then each mark once', () => {
  const card = (...lines: string[][]) => lines.map((batting) => ({ batting }));
  const live = learn(odi());
  const first = detectBatters('M1', card(['^P1.48.40.5.1', 'P2.61.50.6.0.0.0.c.B1.F1/40.2-88.1', 'P3']), live, 30 * SECOND);
  assert.deepEqual([first.events, first.seen.batters], [[], { '0:P2': 50 }]);

  const next = detectBatters('M1', card(['P1.52.44.5.1/35-80', 'P2.61.50.6.0.0.0.c.B1.F1', 'P3.3.4']), first.seen, 30 * SECOND);
  assert.deepEqual(next.events.map((e) => [e.key, e.moment, e.batter]), [['ms:M1:P1:0:50', 'fifty', { key: 'P1', runs: 52, balls: 44 }]]);
  assert.deepEqual(detectBatters('M1', card(['P1.49.45']), next.seen, 30 * SECOND).events, [], 'a corrected card repeats nothing');

  const both = detectBatters('M1', card(['P1.101.80'], ['P1.55.40']), next.seen, 30 * SECOND);
  assert.deepEqual(both.events.map((e) => e.key), ['ms:M1:P1:0:100', 'ms:M1:P1:1:50'], 'each innings has its own');
  assert.deepEqual(wording(both.events[0], odi(), NAMES, 'V Kohli'), { title: 'V Kohli reaches 100', body: '101 (80) · IND vs AUS' });
  assert.deepEqual(detectBatters('M1', card(['P9.70.40']), next.seen, 11 * MINUTE).events, [], 'after a long gap it is history');
  for (const odd of [null, 'x', [null, { batting: 'P1.60' }, { batting: [7, '', '.60'] }]]) assert.deepEqual(detectBatters('M1', odd, next.seen, 30 * SECOND).events, []);
});

test('after an outage, old wickets are learned quietly but a result is still news', () => {
  const four = learn(odi({ firstInningsScore: '90/4(18.2' }));
  assert.deepEqual(keys(odi({ firstInningsScore: '120/7(28.0' }), four, 11 * MINUTE), []);
  const over = odi({ packedState: 9, statusText: 'IND won by 20 runs' });
  assert.deepEqual(keys(over, four, 60 * MINUTE), ['result:M1']);
  assert.deepEqual(keys(over, four, 4 * 60 * MINUTE), []);
});

test('a finish waits a little for its result line, then goes without', () => {
  const live = learn(odi({ firstInningsScore: '90/4(18.2' }));
  const over = odi({ packedState: 9, statusText: 'Tea Break', firstInningsScore: '90/4(18.2' });
  const held = detect('M1', over, live, NOW, 30 * SECOND);
  assert.deepEqual([held.events, held.seen.status, held.seen.overAt], [[], 'LIVE', NOW]);
  assert.deepEqual(detect('M1', { ...over, statusText: 'AUS won by 6 wickets' }, held.seen, NOW + MINUTE, MINUTE).events.map((e) => e.key), ['result:M1']);
  const late = detect('M1', over, held.seen, NOW + 3 * MINUTE, MINUTE);
  assert.deepEqual(wording(late.events[0], over, NAMES), { title: 'IND vs AUS has finished', body: 'IND 90/4' });
});

test('results read as a sentence, and a code is never printed', () => {
  const result = { moment: 'result', key: 'result:M1' } as const;
  const title = (m: Partial<ListMatch>) => wording(result, odi(m), NAMES).title;
  assert.equal(title({ statusText: 'IND won by 20 runs' }), 'IND won by 20 runs');
  assert.equal(title({ statusText: 'Match Drawn' }), 'IND vs AUS: Match Drawn');
  assert.equal(title({ statusCode: '$x', statusText: '$x' }), 'IND vs AUS: No result');
  assert.equal(title({ statusCode: 'q' }), 'IND vs AUS: Match abandoned');
  const scores = { format: 'Test', packedState: 10, firstInningsScore: '250/10(80', secondInningsScore: '300/8!(90', thirdInningsScore: '120/4(30' };
  assert.equal(wording(result, odi(scores), NAMES).body, 'IND 250 & 120/4 · AUS 300/8d');
});

test('looks are close while scores move, rare overnight, and early for a start', () => {
  const upcoming = (inMs: number) => odi({ packedState: 1, startTime: NOW + inMs });
  assert.equal(pace([odi()], NOW, 0), 30 * SECOND);
  assert.equal(pace([odi()], NOW, 3 * 60 * MINUTE), 5 * MINUTE);
  assert.equal(pace([upcoming(20 * MINUTE)], NOW, 0), 15 * MINUTE);
  assert.equal(pace([upcoming(2 * MINUTE)], NOW, 0), MINUTE);
  assert.equal(pace([upcoming(9 * 60 * MINUTE)], NOW, 0), 30 * MINUTE);
  assert.equal(pace([odi({ packedState: 1, startTime: '2h : 10m' })], NOW, 0), 5 * MINUTE, 'a start time it cannot read');
  assert.equal(pace([], NOW, 0), 30 * MINUTE);
});

// ---------------------------------------------------------------- The hub

type Push = { url: string; headers: Record<string, string> };
let list: Record<string, unknown>;
let sent: Push[];
let answer: (url: string) => number | Promise<number>;
let retryAfter: string | null;
let upstreamCalls: string[];
let upstreamDown: boolean;
let mappingDown: boolean;
let card: unknown;
let cardDown: boolean;

Object.assign(globalThis, {
  fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (/googleapis|apple|mozilla|windows/.test(url)) {
      sent.push({ url, headers: init!.headers as Record<string, string> });
      const status = await answer(url);
      return new Response(null, { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });
    }
    upstreamCalls.push(url);
    if (upstreamDown) return new Response('no', { status: 500 });
    if (url.includes('getSC4')) return cardDown ? new Response('no', { status: 500 }) : Response.json(card);
    if (!url.includes('/mapping')) return Response.json(list);
    if (mappingDown) return new Response('no', { status: 500 });
    return Response.json({
      t: [{ f_key: 'T1', n: 'India', sn: 'IND' }, { f_key: 'T2', n: 'Australia', sn: 'AUS' }, { f_key: 'T8', n: 'Eights', sn: 'EIG' }, { f_key: 'T9', n: 'Nines', sn: 'NIN' }],
      s: [{ f_key: 'S1', n: 'Trophy' }, { f_key: 'S9', n: 'Cup' }],
      p: [{ f_key: 'P1', n: 'V Kohli' }],
    });
  },
});

// As the upstream sends a match, before shaping.
const raw = (over: object = {}) => ({ b: 'T1', c: 'T2', q: '^S1', fo: 'ODI', n: 5, d: 1, ti: NOW - 60 * MINUTE, j: '90/4(18.2', ...over });

let VAPID: string;
async function hub() {
  VAPID ??= (await newKey()).text;
  let alarm: number | null = null;
  const sql = new Sql();
  const queued: Array<{ title: string; body: string }> = [];
  const exec = sql.exec.bind(sql);
  let written = 0;
  sql.exec = (query, ...bindings) => {
    if (query.startsWith('INSERT INTO outbox')) queued.push(JSON.parse(String(bindings[3])));
    const cursor = exec(query, ...bindings);
    written += cursor.rowsWritten;
    return cursor;
  };
  const storage = { sql, getAlarm: async () => alarm, setAlarm: async (at: number) => void (alarm = at) };
  const make = () => new PushHub({ storage } as never, { VAPID_KEY: VAPID });
  let h = make();
  const post = async (path: string, body: unknown, from = '') => (await h.fetch(new Request(`https://push${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'x-push-address': from } }))).status;
  const outbox = () => sql.exec('SELECT * FROM outbox').toArray();
  return {
    post,
    sql,
    alarm: () => alarm,
    written: () => written,
    outbox,
    subs: () => sql.exec('SELECT * FROM subs ORDER BY id').toArray(),
    run: () => h.alarm(),
    /** The runtime drops the object between runs; only storage is left. */
    sleep: () => void (h = make()),
    /** Every alert queued so far: they leave the outbox within the run. */
    queued,
  };
}

const clock = (t: { mock: { timers: { enable(o: object): void; setTime(ms: number): void } } }) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  let now = NOW;
  return { pass: (ms: number) => t.mock.timers.setTime((now += ms)) };
};

beforeEach(() => {
  list = { M1: raw(), M2: raw({ b: 'T8', c: 'T9', q: 'S9' }) };
  sent = [];
  upstreamCalls = [];
  answer = () => 201;
  retryAfter = null;
  upstreamDown = false;
  mappingDown = false;
  card = [{ b: ['P1.40.30', 'P2.10.12'] }];
  cardDown = false;
});

test('signing up sends a first alert, and a wicket reaches only those who follow the match', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  assert.equal(await h.post('/subscribe', signUp()), 200);
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint(2), teams: ['T5'] })), 200);
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint(3), teams: [], series: ['S1'], moments: ['result'] })), 200);
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint(4), teams: ['T2'], series: ['S1'] })), 200);
  assert.equal(sent.length, 4, 'each new address gets the first alert');
  assert.ok(h.alarm()! <= NOW + SECOND);

  sent = [];
  pass(SECOND);
  await h.run();
  assert.equal(sent.length, 0, 'the first look only learns');
  assert.equal(h.alarm(), NOW + SECOND + 30 * SECOND);

  h.sleep();
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  await h.run();
  assert.deepEqual(sent.map((s) => s.url).sort(), [endpoint(1), endpoint(4)], 'once each, however many ways it is followed');
  assert.equal(sent[0].headers.Topic, 'wicket-M1');
  assert.equal(sent[0].headers.TTL, '600');
  assert.equal(h.outbox().length, 0);

  sent = [];
  h.sleep();
  pass(30 * SECOND);
  await h.run();
  assert.equal(sent.length, 0);

  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 20 runs' });
  await h.run();
  assert.deepEqual(sent.map((s) => s.url).sort(), [endpoint(1), endpoint(3), endpoint(4)]);
});

test('the same settings again cost nothing, new ones replace the old, and leaving removes everything', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.post('/subscribe', signUp());
  assert.equal(sent.length, 1);
  assert.equal(h.subs().length, 1);
  await h.post('/subscribe', signUp({ teams: ['T2'], series: ['S4'] }));
  assert.deepEqual(h.subs().map((s) => s.wants), [stored({ 's:S4': 7, 't:T2': 7 })]);
  assert.equal(await h.post('/unsubscribe', { endpoint: endpoint() }), 204);
  assert.equal(h.subs().length, 0);
  assert.equal(await h.post('/unsubscribe', { endpoint: endpoint() }), 204, 'twice is fine');
  await h.run();
  assert.equal(upstreamCalls.length, 0, 'with nobody signed up nothing is read');
});

test('an address its push service does not know is never stored', async (t) => {
  clock(t);
  const h = await hub();
  answer = () => 404;
  assert.equal(await h.post('/subscribe', signUp()), 410);
  answer = () => 503;
  assert.equal(await h.post('/subscribe', signUp()), 503);
  assert.equal(h.subs().length, 0);
  assert.equal(await h.post('/subscribe', { nope: 1 }), 400);
});

test('sign-ups stop at the ceiling, and those already in can still change theirs', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  for (let i = 2; i <= MAX_SUBSCRIBERS; i++) {
    h.sql.exec('INSERT INTO subs (endpoint, p256dh, auth, wants, at) VALUES (?, ?, ?, ?, ?)', endpoint(i), KEYS.p256dh, KEYS.auth, '{}', NOW);
  }
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint('late') })), 409);
  assert.equal(await h.post('/subscribe', signUp({ teams: ['T2'] })), 200);
});

test('a big audience goes out in batches the free plan allows, nobody twice, nobody missed', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  for (let i = 2; i <= 95; i++) {
    h.sql.exec('INSERT INTO subs (endpoint, p256dh, auth, wants, at) VALUES (?, ?, ?, ?, ?)', endpoint(i), KEYS.p256dh, KEYS.auth, stored({ 't:T1': 7 }), NOW);
  }
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  const sizes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const before = sent.length;
    upstreamCalls = [];
    await h.run();
    sizes.push(sent.length - before);
    assert.ok(sent.length - before + upstreamCalls.length <= 50, 'within one run’s calls');
    h.sleep();
    pass(SECOND);
  }
  assert.deepEqual(sizes, [SENDS_PER_RUN, SENDS_PER_RUN, 15]);
  assert.equal(new Set(sent.map((s) => s.url)).size, 95);
});

test('a run cut short after marking its batch does not send it again', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  // The runtime ends the object mid-send: its answer never comes.
  let reached = () => {};
  let end = (_: number) => {};
  const sending = new Promise<void>((resolve) => (reached = resolve));
  answer = () => (reached(), new Promise<number>((resolve) => (end = resolve)));
  const cut = h.run();
  await sending;
  h.sleep();
  answer = () => 201;
  pass(SECOND);
  await h.run();
  assert.deepEqual([sent.length, h.outbox().length], [1, 0]);
  end(201);
  await cut;
});

test('a retry never lands on top of newer news', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  answer = () => 503;
  await h.run();
  assert.equal(h.outbox().length, 1, 'the fifth waits for its retry');
  pass(30 * SECOND);
  list.M1 = raw({ j: '99/6(20.1' });
  answer = () => 201;
  await h.run();
  assert.deepEqual([sent.length, h.outbox().length], [2, 0], 'the sixth goes instead of it');
});

test('dead addresses are dropped, refused ones after a few, busy ones tried again after a rest', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  for (const n of [1, 2, 3]) await h.post('/subscribe', signUp({ endpoint: endpoint(n) }));
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 20 runs' });
  answer = (url) => (url === endpoint(1) ? 410 : url === endpoint(2) ? 429 : 403);
  await h.run();
  assert.deepEqual(sent.map((s) => s.url).sort(), [endpoint(1), endpoint(2), endpoint(3)]);
  assert.deepEqual(h.subs().map((s) => [s.endpoint, s.failures]), [[endpoint(2), 0], [endpoint(3), 1]]);

  const waits: number[] = [];
  for (let i = 0; i < 2; i++) {
    waits.push((h.alarm()! - Date.now()) / SECOND);
    pass(h.alarm()! - Date.now());
    if (i) answer = () => 201;
    else retryAfter = '240';
    await h.run();
  }
  assert.deepEqual(waits, [30, 240], 'the push service’s own wait wins when it is longer');
  assert.deepEqual(sent.slice(3).map((s) => s.url), [endpoint(2), endpoint(2)]);
  assert.equal(h.outbox().length, 0);
});

test('a push service that stays busy is given up on', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 20 runs' });
  answer = () => 503;
  for (let i = 0; i < 12; i++) {
    await h.run();
    pass(Math.max(0, h.alarm()! - Date.now()));
  }
  assert.deepEqual([sent.length, h.outbox().length, h.subs().length], [5, 0, 1]);
});

test('sides that swap at the toss, or are named late, are still called by their own names', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  list.M1 = raw({ c: 'TBC', n: 1, j: undefined, ti: NOW + 10 * MINUTE });
  await h.post('/subscribe', signUp());
  await h.run();
  for (const m of [{ n: 1, j: undefined }, { b: 'T2', c: 'T1', j: '10/0(1.0' }, { b: 'T2', c: 'T1', j: '12/1(1.3' }]) {
    pass(30 * SECOND);
    list.M1 = raw(m);
    h.sql.exec('UPDATE meta SET v = ? WHERE k = ?', JSON.stringify({ okAt: Date.now() - 30 * SECOND }), 'run');
    await h.run();
  }
  assert.deepEqual(h.queued.map((p) => p.title), ['AUS vs IND is live', 'Wicket: AUS 12/1']);
  assert.equal(h.queued[0].body, 'Trophy');
  assert.equal(upstreamCalls.filter((u) => u.includes('/mapping')).length, 2, 'asked again only while a side is unknown');
});

test('a result still without its line is looked at again soon', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'Innings Break' });
  await h.run();
  assert.equal(h.alarm()! - Date.now(), 30 * SECOND);
});

test('one unreadable match leaves the others their alerts', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ teams: ['T1', 'T8'] }));
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list = { M0: null, M2: raw({ b: 'T8', c: 'T9', q: 7, j: 7 }), M1: raw({ j: '95/5(19.3' }) };
  await h.run();
  assert.equal(sent.length, 1);
  assert.equal(h.alarm()! - Date.now(), 30 * SECOND);
});

test('an address swapped while a send to the old one fails is kept', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  answer = async (url) => (url === endpoint(9) ? 201 : (await h.post('/subscribe', { endpoint: endpoint(9), keys: KEYS, replaces: endpoint(1) }), 410));
  await h.run();
  assert.deepEqual(h.subs().map((s) => s.endpoint), [endpoint(9)]);
});

test('changes are few rows each, limited for a browser and for the day, and never flood the upstream', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  const many = (p: string) => signUp({ teams: Array.from({ length: 60 }, (_, i) => `${p}${i}`) });
  await h.post('/subscribe', many('A'));
  await h.run();
  upstreamCalls = [];
  const before = h.written();
  const answers: number[] = [];
  for (let i = 0; i < CHANGES_PER_BROWSER + 3; i++) {
    answers.push(await h.post('/subscribe', many(i % 2 ? 'A' : 'B')));
    assert.ok(h.alarm()! >= NOW + 30 * SECOND, 'no look before the usual one');
  }
  assert.equal(answers.indexOf(429), CHANGES_PER_BROWSER);
  assert.ok((h.written() - before) / CHANGES_PER_BROWSER <= 6, String(h.written() - before));
  assert.equal(await h.post('/unsubscribe', { endpoint: endpoint() }), 204, 'leaving is never refused');

  const joins: number[] = [];
  for (let i = 0; i < JOINS_PER_ADDRESS + 1; i++) {
    joins.push(await h.post('/subscribe', signUp()));
    await h.post('/unsubscribe', { endpoint: endpoint() });
  }
  assert.equal(joins.indexOf(429), JOINS_PER_ADDRESS - 1, 'joining again and again counts too');

  h.sql.exec('UPDATE meta SET v = ? WHERE k = ?', JSON.stringify({ day: Math.floor(NOW / 86_400_000), n: CHANGES_PER_DAY }), 'changes');
  h.sleep();
  assert.equal(await h.post('/subscribe', signUp()), 503);
  pass(24 * 60 * MINUTE);
  assert.equal(await h.post('/subscribe', signUp()), 200);
});

test('one address cannot use up the day’s changes for everyone', async (t) => {
  clock(t);
  const h = await hub();
  const browsers = Math.ceil(CHANGES_PER_ADDRESS / CHANGES_PER_BROWSER) + 1;
  const answers: number[] = [];
  for (let i = 0; i < browsers; i++) {
    for (let j = 0; j < CHANGES_PER_BROWSER; j++) answers.push(await h.post('/subscribe', signUp({ endpoint: endpoint(i), teams: [`T${j}`] }), '203.0.113.9'));
  }
  assert.equal(answers.indexOf(429), CHANGES_PER_ADDRESS);
  sent = [];
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint('new') }), '203.0.113.9'), 429);
  assert.equal(sent.length, 0, 'no "Alerts are on" before a refusal');
  assert.equal(await h.post('/subscribe', signUp({ endpoint: endpoint('other') }), '198.51.100.7'), 200);
});

test('an address’s counts outlive the hub, name no address, and go the next day', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  const from = '203.0.113.9';
  const join = async (address: string) => {
    const status = await h.post('/subscribe', signUp(), address);
    await h.post('/unsubscribe', { endpoint: endpoint() });
    h.sleep();
    return status;
  };
  for (let i = 0; i < JOINS_PER_ADDRESS; i++) assert.equal(await join(from), 200);
  assert.equal(await join(from), 429);
  assert.equal(await join('198.51.100.7'), 200);

  const stored = h.sql.exec('SELECT * FROM tallies').toArray();
  assert.equal(stored.length, 2);
  assert.ok(!JSON.stringify(stored).includes('203.0'));
  await h.post('/kick', {});
  assert.equal(h.sql.exec('SELECT * FROM tallies').toArray().length, 2, 'today’s stay');

  pass(24 * 60 * MINUTE);
  assert.equal(await join(from), 200);
  await h.post('/kick', {});
  const [left, ...more] = h.sql.exec('SELECT * FROM tallies').toArray();
  assert.equal(more.length, 0);
  assert.ok(!stored.some((r) => r.code === left.code), 'the same address reads differently each day');
});

test('yesterday’s address codes go without the hourly check too, and with alerts switched off', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  const days = () => h.sql.exec('SELECT day FROM tallies').toArray().length;
  await h.post('/subscribe', signUp(), '203.0.113.9');
  pass(24 * 60 * MINUTE);
  await h.post('/subscribe', signUp({ endpoint: endpoint(2) }), '198.51.100.7');
  assert.equal(days(), 1, 'the next sign-up clears them');
  pass(24 * 60 * MINUTE);
  await h.post('/tidy', {});
  assert.equal(days(), 0);
});

test('sign-ups a push service refuses cost no rows, and count while the hub is awake', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ endpoint: endpoint('kept') }), '198.51.100.7');
  answer = () => 404;
  const before = h.written();
  const answers: number[] = [];
  for (let i = 0; i <= JOINS_PER_ADDRESS; i++) answers.push(await h.post('/subscribe', signUp({ endpoint: endpoint(i) }), '203.0.113.9'));
  assert.equal(answers.indexOf(429), JOINS_PER_ADDRESS);
  assert.equal(h.written(), before);
});

test('a sign-up left with nothing that can be followed ends the one before it', async (t) => {
  clock(t);
  const h = await hub();
  assert.equal(await h.post('/subscribe', signUp({ teams: [''] })), 200);
  assert.deepEqual([h.subs().length, sent.length], [0, 0], 'nothing stored, no first alert');
  await h.post('/subscribe', signUp());
  assert.equal(await h.post('/subscribe', signUp({ teams: ['', 'a-b'], moments: ['six'] })), 200);
  assert.equal(h.subs().length, 0);
});

test('a day’s writes used up does not make a run throw', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  const exec = h.sql.exec;
  h.sql.exec = (query, ...bindings) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/.test(query)) throw new Error('exceeded');
    return exec(query, ...bindings);
  };
  await h.run();
  assert.equal(h.alarm()! - Date.now(), 10 * MINUTE);
});

test('an old alert left in the queue is thrown away', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  await h.run();
  sent = [];
  h.sql.exec('INSERT INTO outbox (moment, keys, topic, payload, at) VALUES (?, ?, ?, ?, ?)', 'wicket', '["t:T1"]', 'x', '{}', NOW);
  pass(11 * MINUTE);
  await h.run();
  assert.deepEqual([sent.length, h.outbox().length], [0, 0]);
});

test('an upstream outage is asked about less and less, and names that fail hold the alert back', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  mappingDown = true;
  await h.post('/subscribe', signUp());
  await h.run();
  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ j: '95/5(19.3' });
  await h.run();
  assert.equal(sent.length, 0);
  assert.equal(h.alarm()! - Date.now(), 30 * SECOND);
  mappingDown = false;
  pass(30 * SECOND);
  await h.run();
  assert.equal(sent.length, 1);

  upstreamDown = true;
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    pass(Math.max(0, h.alarm()! - Date.now()));
    await h.run();
    waits.push((h.alarm()! - Date.now()) / SECOND);
  }
  assert.deepEqual(waits, [30, 60, 120, 240, 480, 600, 600]);
});

test('a list it cannot read is left alone for a while rather than asked for every second', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  list = { M1: raw({ j: 7, b: 'T1' }) };
  await h.run();
  assert.ok(h.alarm()! - Date.now() >= 30 * SECOND);
});

test('a browser that swaps its address keeps what it follows', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  assert.equal(await h.post('/subscribe', { endpoint: endpoint(9), keys: KEYS, replaces: endpoint(1) }), 204);
  assert.deepEqual(h.subs().map((s) => [s.endpoint, s.wants]), [[endpoint(9), stored({ 't:T1': 7 })]]);
  assert.equal(await h.post('/subscribe', { endpoint: endpoint(8), keys: KEYS, replaces: endpoint(1) }), 404);
});

test('a swap to an address no browser is behind is refused, and counts against its sender', async (t) => {
  clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp());
  const swap = (n: number, from = 1) => h.post('/subscribe', { endpoint: endpoint(n), keys: KEYS, replaces: endpoint(from) });
  answer = (url) => (url === endpoint(9) ? 404 : 201);
  assert.equal(await swap(9), 410);
  answer = () => 503;
  assert.equal(await swap(9), 503);
  assert.deepEqual(h.subs().map((s) => s.endpoint), [endpoint(1)], 'the sign-up stays where it was');

  answer = () => 201;
  assert.equal(await swap(8), 204);
  assert.equal(h.sql.exec('SELECT changes FROM tallies').one().changes, 2);
  h.sql.exec('UPDATE subs SET changes = 0');
  for (let i = 0; i < CHANGES_PER_BROWSER; i++) await swap(i % 2 ? 8 : 7, i % 2 ? 7 : 8);
  assert.equal(await swap(6, 8), 429, 'one browser, however it moves about');
});

test('any match, one match, or one player: each alert reaches only those who want it there', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  list.M2 = raw({ b: 'T8', c: 'T9', q: 'S9', j: '40/4(8.0' });
  await h.post('/subscribe', signUp({ wants: { '*': ['result'] } }));
  await h.post('/subscribe', signUp({ endpoint: endpoint(2), wants: { 'm:M2': ['wicket', 'team'] } }));
  await h.post('/subscribe', signUp({ endpoint: endpoint(3), wants: { 'p:P1': ['fifty'] } }));
  await h.post('/subscribe', signUp({ endpoint: endpoint(4), wants: { 't:T1': ['hundred', 'wicket'] } }));
  await h.run();
  assert.equal(upstreamCalls.filter((u) => u.includes('getSC4')).length, 2, 'a player can be in either match: both cards are learned');
  sent = [];
  upstreamCalls = [];

  pass(30 * SECOND);
  h.sleep();
  list.M2 = raw({ b: 'T8', c: 'T9', q: 'S9', j: '52/5(9.0' });
  card = [{ b: ['P1.51.40', 'P2.10.12'] }];
  await h.run();
  assert.deepEqual(sent.map((s) => [s.url, s.headers.Topic, s.headers.TTL]).sort(), [
    [endpoint(2), 'team-M2', '1800'], [endpoint(2), 'wicket-M2', '600'], [endpoint(3), 'fifty-M2-P1', '1800'],
  ]);
  assert.deepEqual(h.queued.map((q) => q.title).sort(), ['EIG reach 50', 'V Kohli reaches 50', 'Wicket: EIG 52/5']);
  assert.equal(upstreamCalls.filter((u) => u.includes('getSC4')).length, 1, 'only the card whose totals moved is read again');

  sent = [];
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 20 runs' });
  await h.run();
  assert.deepEqual(sent.map((s) => s.url), [endpoint(1)]);
});

test('scorecards are read a few a look, those waiting longest first, and wait for their batters’ names', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  list = Object.fromEntries(Array.from({ length: CARDS_PER_LOOK + 2 }, (_, i) => [`M${i}`, raw({ q: `S${i}` })]));
  await h.post('/subscribe', signUp({ wants: { '*': ['fifty'] } }));
  await h.run();
  const reads = () => upstreamCalls.filter((u) => u.includes('getSC4')).map((u) => new URL(u).searchParams.toString());
  assert.equal(reads().length, CARDS_PER_LOOK);
  const first = reads();
  upstreamCalls = [];
  pass(30 * SECOND);
  await h.run();
  assert.equal(reads().length, 2, 'the two left over, and nothing whose totals stayed put');
  assert.ok(reads().every((r) => !first.includes(r)));

  upstreamCalls = [];
  sent = [];
  mappingDown = true;
  list.M0 = raw({ q: 'S0', j: '95/4(19.0' });
  card = [{ b: ['P1.55.40'] }];
  pass(30 * SECOND);
  await h.run();
  assert.equal(sent.length, 0);
  mappingDown = false;
  pass(30 * SECOND);
  await h.run();
  assert.deepEqual(h.queued.map((q) => q.title), ['V Kohli reaches 50'], 'read again once the name is known');
});

test('a hundred with the winning runs is still sent, and a batter with no name goes unnamed', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ wants: { 'p:P1': ['hundred'], 'p:P7': ['fifty'] } }));
  await h.run();
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 6 wickets', j: '99/4(19.0' });
  card = [{ d: '99/4(114', b: ['P1.101.70', 'P7.52.30'] }];
  await h.run();
  assert.deepEqual(h.queued.map((q) => q.title).sort(), ['A fifty in IND vs AUS', 'V Kohli reaches 100']);
});

test('a card that is behind at the finish is read again until it catches up', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ wants: { 'p:P1': ['hundred'] } }));
  await h.run();
  pass(30 * SECOND);
  list.M1 = raw({ n: 9, res: 'IND won by 6 wickets', j: '99/4(19.0' });
  card = [{ d: '95/4(112', b: ['P1.97.68'] }];
  await h.run();
  assert.equal(h.queued.length, 0);
  pass(30 * SECOND);
  card = [{ d: '99/4(114', b: ['P1.101.70'] }];
  await h.run();
  assert.deepEqual(h.queued.map((q) => q.title), ['V Kohli reaches 100']);
  upstreamCalls = [];
  pass(30 * SECOND);
  await h.run();
  assert.equal(upstreamCalls.filter((u) => u.includes('getSC4')).length, 0, 'caught up: read no more');
});

test('milestones passed while scorecards were failing are learned, not sent', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ wants: { 'p:P1': ['fifty'] } }));
  await h.run();
  cardDown = true;
  for (let i = 0; i < 30; i++) {
    pass(30 * SECOND);
    list.M1 = raw({ j: `${100 + i}/4(20.0` });
    await h.run();
  }
  cardDown = false;
  card = [{ b: ['P1.60.40'] }];
  pass(30 * SECOND);
  list.M1 = raw({ j: '140/4(25.0' });
  await h.run();
  assert.equal(h.queued.length, 0);
});

test('a scorecard that keeps failing, or lags the list, is asked for again without holding up the rest', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  list = Object.fromEntries(Array.from({ length: CARDS_PER_LOOK + 1 }, (_, i) => [`M${i}`, raw({ q: `S${i}` })]));
  await h.post('/subscribe', signUp({ wants: { '*': ['fifty'] } }));
  const read = () => upstreamCalls.filter((u) => u.includes('getSC4')).map((u) => new URL(u).searchParams.get('key'));
  upstreamDown = true;
  await h.run();
  upstreamDown = false;
  pass(10 * MINUTE);
  upstreamCalls = [];
  await h.run();
  assert.equal(read().length, CARDS_PER_LOOK, 'the list failed: nothing was read');

  upstreamCalls = [];
  pass(30 * SECOND);
  await h.run();
  assert.deepEqual(read(), [`M${CARDS_PER_LOOK}`], 'the one left over, not those already read');

  card = [{ d: '80/4(100', b: ['P1.40.30'] }];
  list.M0 = raw({ q: 'S0', j: '95/4(19.0' });
  for (let i = 0; i < 2; i++) {
    upstreamCalls = [];
    pass(30 * SECOND);
    await h.run();
    assert.deepEqual(read(), ['M0'], `a card behind the list is read again (${i})`);
  }
});

test('a key no sign-up could hold never reaches the audience query', async (t) => {
  const { pass } = clock(t);
  const h = await hub();
  await h.post('/subscribe', signUp({ wants: { '*': ['wicket'] } }));
  list.M1 = raw({ q: 'S"1' });
  await h.run();
  pass(30 * SECOND);
  list.M1 = raw({ q: 'S"1', j: '95/5(19.3' });
  await h.run();
  assert.equal(sent.length, 2, 'the first alert and the wicket');
});

test('sign-ups stored before wants are read as what they followed', async () => {
  VAPID ??= (await newKey()).text;
  const sql = new Sql();
  sql.exec(`CREATE TABLE subs (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE, p256dh TEXT, auth TEXT, moments INTEGER, follows TEXT, at INTEGER, failures INTEGER DEFAULT 0, day INTEGER DEFAULT 0, changes INTEGER DEFAULT 0)`);
  sql.exec('INSERT INTO subs (endpoint, p256dh, auth, moments, follows, at) VALUES (?, ?, ?, ?, ?, ?)', endpoint(), KEYS.p256dh, KEYS.auth, 6, '["s:S1","t:T1"]', NOW);
  new PushHub({ storage: { sql, getAlarm: async () => null, setAlarm: async () => {} } } as never, { VAPID_KEY: VAPID });
  assert.deepEqual(sql.exec('SELECT wants FROM subs').toArray(), [{ wants: stored({ 's:S1': 6, 't:T1': 6 }) }]);
});

// ---------------------------------------------------------------- The routes

const SITE = 'https://pulsecrease.vercel.app';
async function call(path: string, init: RequestInit = {}, extra: object = {}) {
  VAPID ??= (await newKey()).text;
  const passed: string[] = [];
  const stub = { idFromName: () => 'push', get: () => ({ fetch: async (url: string) => (passed.push(url), new Response(null, { status: 204 })) }) };
  const env = { ALLOWED_ORIGINS: SITE, PUSH_HUB: stub, VAPID_KEY: VAPID, ...extra };
  const res = await worker.fetch(new Request(`https://api.example.dev${path}`, init) as never, env as never, { waitUntil() {} } as never);
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, passed };
}
const JSON_POST = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };

test('the routes hand out the public half of the key only, and take sign-ups from the site alone', async () => {
  const key = await call('/push/key');
  assert.deepEqual(key.body, { key: VAPID.split('.')[0] });
  assert.equal((await call('/push/key', {}, { VAPID_KEY: undefined })).status, 503);

  assert.deepEqual((await call('/push/subscribe', JSON_POST)).passed, ['https://push/subscribe']);
  assert.equal((await call('/push/subscribe', JSON_POST, { WORKER_PROXY_SECRET: 's' })).status, 403);
  assert.equal((await call('/push/subscribe', { ...JSON_POST, headers: { ...JSON_POST.headers, 'x-pulse-proxy-secret': 's' } }, { WORKER_PROXY_SECRET: 's' })).status, 200);
  assert.equal((await call('/push/subscribe')).status, 405);
  assert.equal((await call('/push/subscribe', { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await call('/push/subscribe', { ...JSON_POST, body: 'x'.repeat(9_000) })).status, 413);

  // Sent in pieces with no length given: read only as far as the limit.
  let pulled = 0;
  const endless = new ReadableStream({ pull: (c) => (pulled++, c.enqueue(new Uint8Array(1_024).fill(120))) });
  const streamed = await call('/push/subscribe', { ...JSON_POST, body: endless, duplex: 'half' } as RequestInit);
  assert.deepEqual([streamed.status, streamed.passed], [413, []]);
  assert.ok(pulled < 20, `${pulled} pieces read`);
  assert.equal((await call('/push/subscribe', JSON_POST, { PUSH_LIMITER: { limit: async () => ({ success: false }) } })).status, 429);
  assert.equal((await call('/push/kick', JSON_POST)).status, 404, 'the inner route is not reachable from outside');
});
