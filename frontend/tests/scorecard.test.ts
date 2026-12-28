// The scorecard decoders and the readings built on them, pinned to real
// payloads.
//
// The packed strings the upstream serves have no field names in them, so a decoder that
// reads the wrong slot produces numbers that look plausible and are wrong — the
// fall of wickets once read a 66-run first wicket as 102 because the batting
// line's team runs and team balls are the other way round from what this file's
// notes claimed. Nothing but arithmetic against a real innings catches that, so
// the fixtures below are verbatim payloads and the assertions are the identities
// a scorecard has to satisfy.

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { getApiScorecard, getApiMatchFeed, resultText, toMatch } from '../lib/api';
import { settleCard } from '../lib/innings';
import { matchSituation, creaseContext } from '../lib/situation';
import { equationSentence, liveEquation } from '../lib/telemetry';
import type { InningsScore, Match, Team } from '../types';

// --- fixtures ---------------------------------------------------------------
//
// IND v SL, 2nd Test, Colombo, day 3, as /match/scorecard served it. Trimmed to
// the fields the decoder reads and to the players it needs, with the arithmetic
// of the full innings intact.

const IND_INNINGS = {
  teamKey: 'O',
  total: '503/9(828',
  extras: '8.3.7.3.0',
  batting: [
    '15K.45.53.9.0.102.66.1.1JR/47.54-66.26/',
    'AK.18.33.2.1.64.37.2.J4.FH/36.81-52.09/',
    'EI.117.193.12.0.458.281.1.O22/60.20-59.96/',
    'O5.50.108.6.0.311.186.2.1JR.FH/43.38-61.74/',
    'RJ.31.40.3.0',
    'KY.12.15.1.0',
  ],
  bowling: ['1JR.106.174.5.4', 'J4.68.120.4.1'],
  partnerships: ['15K.19.31.AK.18.33.37.64', '15K.26.22.EI.3.16.29.38', 'RJ.31.40.KY.12.15.44.55'],
};

// Trimmed to four dismissed batters and one still to come, so the total is set to
// the four wickets the lines actually account for — a fixture whose ledger and
// wicket count disagree would be testing an impossible innings.
const SL_INNINGS = {
  teamKey: 'T',
  total: '205/4(360',
  extras: '0.3.1.5.0',
  batting: [
    '4XE.1.6.0.0.8.1.2.EF.15K/44.14-66.31/',
    '17B.19.25.3.0.57.35.2.EF.16J/-/',
    'NX.2.7.0.0.18.8.5.7OY/8.26-34.12/',
    'BTZ.80.133.9.0.270.171.1.7/0.00-0.00/',
    '17H.12.19.1.0',
    'Q9.15.20.2.0',
  ],
  bowling: ['E1.33.66.0.1', 'EF.46.78.1.3'],
  partnerships: ['4XE.1.6.17B.0.2.1.8', '17B.5.3.NX.2.7.7.10', '17B.14.20.BTZ.12.19.27.39', '17H.12.19.Q9.15.20.27.39'],
};

/**
 * Answer the upstream's endpoints from the fixtures above.
 *
 * The mapping call is answered with an empty body on purpose: an unresolved key
 * must degrade to the key itself, never to `undefined` in a name.
 */
function stubFetch(payload: unknown): void {
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = url.includes('/mapping') ? {} : payload;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

const team = (id: string, shortName: string): Team => ({
  id,
  name: shortName,
  shortName,
  country: shortName,
});

const testMatch = (overrides: Partial<Match> = {}): Match => ({
  id: '12WY',
  homeTeam: team('O', 'IND'),
  awayTeam: team('T', 'SL'),
  series: { id: 'S', name: 'India tour of Sri Lanka 2026' },
  format: 'TEST',
  status: 'LIVE',
  venue: 'Sinhalese Sports Club Ground',
  startTime: '2026-08-23T04:00:00.000Z',
  day: 3,
  ...overrides,
});

// --- the packed batting line ------------------------------------------------

describe('fall of wickets', () => {
  it('reads the team score at each dismissal, balls before runs', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS, SL_INNINGS]);

    const [ind, sl] = await getApiScorecard('12WY');

    // "15K.45.53.9.0.102.66.1..." — 102 balls, 66 runs. Read the other way round
    // this innings' ledger climbs to 817 on a total of 503.
    assert.deepEqual(
      ind.fallOfWickets?.map((w) => [w.wicket, w.runs]),
      [
        [1, 37],
        [2, 66],
        [3, 186],
        [4, 281],
      ]
    );

    // Every entry inside the innings total, and never going backwards.
    for (const inn of [ind, sl]) {
      const fow = inn.fallOfWickets ?? [];
      fow.forEach((w, i) => {
        assert.ok(w.runs <= inn.runs, `${inn.teamShortName} wicket ${w.wicket} above the total`);
        if (i > 0) assert.ok(w.runs >= fow[i - 1].runs, 'ledger went backwards');
      });
    }
  });

  it('numbers wickets in the order they fell, not batting order', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS]);

    const [ind] = await getApiScorecard('12WY');

    // The card lists Rahul second and he was out first.
    assert.equal(ind.fallOfWickets?.[0].name, 'AK');
    assert.equal(ind.fallOfWickets?.[0].playerRuns, 18);
  });

  it('skips a retirement, which is not a wicket', async (t) => {
    t.after(() => mock.restoreAll());
    // Dismissal code 11 is retired hurt: an innings that ended, no wicket taken.
    stubFetch([
      {
        ...IND_INNINGS,
        total: '120/1(200',
        batting: ['15K.45.53.9.0.102.66.11.1JR/-/', 'AK.18.33.2.1.64.37.2.J4.FH/-/'],
      },
    ]);

    const [inn] = await getApiScorecard('12WY');

    assert.equal(inn.fallOfWickets?.length, 1);
    assert.equal(inn.fallOfWickets?.[0].name, 'AK');
  });
});

describe('the batting record of a player yet to bat', () => {
  const yetToBat = async (batting: string[]) => {
    stubFetch([{ teamKey: 'O', total: '10/0(12', batting }]);
    const [inn] = await getApiScorecard('12WY');
    return inn;
  };

  it('reads the average and strike rate after the slash', async (t) => {
    t.after(() => mock.restoreAll());
    const inn = await yetToBat(['QVO.10.12.1.0/36.00-127.43', 'OQC/4.00-66.67']);

    assert.deepEqual(inn.yetToBat, [{ playerId: 'OQC', name: 'OQC', record: { average: 4, strikeRate: 66.67 } }]);
    assert.equal(inn.batting?.[0].runs, 10);
    assert.equal(inn.batting?.[0].strikeRate, 83.33);
  });

  it('has none for a debutant, an all-zero record or a card without the field', async (t) => {
    t.after(() => mock.restoreAll());
    const inn = await yetToBat(['AAA/-', 'BBB/0.00-0.00', 'CCC', 'DDD/']);

    assert.deepEqual(inn.yetToBat, ['AAA', 'BBB', 'CCC', 'DDD'].map((id) => ({ playerId: id, name: id })));
  });

  it('keeps an average of 0 beside a strike rate', async (t) => {
    t.after(() => mock.restoreAll());
    const inn = await yetToBat(['AAA/0.00-50.00']);

    assert.deepEqual(inn.yetToBat?.[0].record, { average: 0, strikeRate: 50 });
  });
});

describe('partnerships', () => {
  it('keeps the upstream figures rather than summing the two batsmen', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS, SL_INNINGS]);

    const [ind] = await getApiScorecard('12WY');
    const first = ind.partnerships?.[0];

    assert.equal(first?.runs, 37);
    assert.equal(first?.balls, 64);
    assert.equal(first?.a.runs, 19);
    assert.equal(first?.b.runs, 18);
  });

  it('marks the last stand unbroken only while wickets remain', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS, SL_INNINGS]);

    const [ind, sl] = await getApiScorecard('12WY');

    // Both innings are open, so both end in a stand still at the crease.
    assert.equal(ind.partnerships?.at(-1)?.unbroken, true);
    assert.equal(sl.partnerships?.at(-1)?.unbroken, true);
    assert.equal(
      (ind.partnerships ?? []).filter((p) => p.unbroken).length,
      1,
      'only one stand can be at the crease'
    );
  });

  // The upstream lists the new pair's stand a ball after the wicket; until then the last stand is a broken one.
  it('does not call a stand unbroken once one of its batters is out', async (t) => {
    t.after(() => mock.restoreAll());
    // The card on the wicket ball itself: 171/4, before the new pair have faced one.
    stubFetch([{ ...SL_INNINGS, total: '171/4(270', partnerships: SL_INNINGS.partnerships.slice(0, -1) }]);

    const [inn] = await getApiScorecard('12WY');

    assert.equal((inn.partnerships ?? []).some((p) => p.unbroken), false);
    assert.equal(creaseContext([inn]).partnership, null);
  });

  it('marks nothing unbroken in an all-out innings', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([{ ...IND_INNINGS, total: '503/10(828' }]);

    const [inn] = await getApiScorecard('12WY');

    assert.equal((inn.partnerships ?? []).some((p) => p.unbroken), false);
  });
});

describe('the crease context', () => {
  it('reports the live stand and the wicket before it', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS, SL_INNINGS]);

    const innings = await getApiScorecard('12WY');
    const { partnership, lastWicket } = creaseContext(innings);

    assert.equal(partnership?.unbroken, true);
    // The ledger's last entry is the wicket the live stand began at.
    assert.equal(lastWicket?.wicket, 4);
    assert.equal(lastWicket?.runs, 171);
  });

  // PAK-W read 37/2 with one wicket on the card: the upstream moves the total the moment
  // a wicket falls and fills the batting lines a tick later. Both readings come
  // off those lines, so both are a wicket behind — the page showed the *first*
  // wicket labelled "Last wicket", beside a stand it had already broken.
  it('says nothing while the card is a wicket behind the score', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([IND_INNINGS, { ...SL_INNINGS, total: '205/5(360' }]);

    const innings = await getApiScorecard('12WY');
    const { partnership, lastWicket } = creaseContext(innings);

    assert.equal(lastWicket, null);
    assert.equal(partnership, null);
  });
});

// --- the readings -----------------------------------------------------------

const inn = (
  teamId: string,
  shortName: string,
  runs: number,
  wickets: number,
  overs: number,
  extra: Partial<InningsScore> = {}
): InningsScore => ({ teamId, teamShortName: shortName, runs, wickets, overs, ...extra });

describe('the match situation', () => {
  it('states the deficit and the runs to avoid the follow on', () => {
    // The position the upstream printed as "SL trail by 300" and "needs 101 more".
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 203, 7, 58, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'SL trail by 300 runs');
    assert.equal(situation.followOn, 'SL need 101 runs more to avoid the follow on');
    assert.equal(situation.target, null);
  });

  it('drops the follow on once the margin is passed', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 304, 7, 90, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.followOn, null);
    assert.equal(situation.margin, 'SL trail by 199 runs');
  });

  it('drops the follow on in a third innings, where the choice is made', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'IND', 503, 9, 138),
      inn('T', 'SL', 250, 10, 90),
      inn('T', 'SL', 40, 2, 12, { inningsNumber: 2, phase: 'CURRENT' }),
    ]);

    assert.equal(situation.followOn, null);
  });

  it('turns a fourth innings into a target', () => {
    const situation = matchSituation(testMatch(), [
      inn('O', 'N-Z', 251, 10, 66.5),
      inn('T', 'WZ', 187, 10, 65.4),
      inn('O', 'N-Z', 222, 10, 51, { inningsNumber: 2 }),
      inn('T', 'WZ', 191, 3, 28.1, { inningsNumber: 2, phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'WZ trail by 95 runs');
    assert.equal(situation.target, 'WZ need 96 runs to win');
  });

  it('says lead when the side batting is ahead', () => {
    const situation = matchSituation(testMatch(), [
      inn('T', 'SL', 200, 10, 60),
      inn('O', 'IND', 260, 4, 70, { phase: 'CURRENT' }),
    ]);

    assert.equal(situation.margin, 'IND lead by 60 runs');
  });

  it('says nothing on a limited-overs match, where the chase is a rate', () => {
    const situation = matchSituation(testMatch({ format: 'T20' }), [
      inn('O', 'ACA', 164, 9, 20),
      inn('T', 'BAN', 93, 4, 13.4, { phase: 'CURRENT' }),
    ]);

    assert.deepEqual(situation, { margin: null, followOn: null, target: null });
  });

  it('says nothing before a ball is bowled', () => {
    assert.deepEqual(matchSituation(testMatch({ status: 'UPCOMING' }), []), {
      margin: null,
      followOn: null,
      target: null,
    });
  });
});

// --- the ball feed ----------------------------------------------------------

describe('over summaries', () => {
  const feedPage = [
    {
      type: 'o',
      id: 1787650687864,
      overIndex: 59,
      inning: 1,
      runs: 1,
      outcomes: '1.0.0.0.0.0',
      score: '205/7',
      battingTeamName: 'Sri Lanka',
      batter1Name: 'Keshara Nuwantha',
      batter1Score: '13(52)',
      batter1Key: 'O22',
      batter2Name: 'Sonal Dinusha',
      batter2Score: '41(67)',
      batter2Key: '17H',
      bowlerName: 'Manav Suthar',
      bowlerFigures: '2-61(14.0)',
      bowlerKey: '7OY',
    },
    {
      type: 'b',
      id: 1787650674733,
      over: '59.6',
      inning: 1,
      outcome: '0',
      headline: 'Manav Suthar to Keshara Nuwantha',
      text: 'Full and tossed up down the leg.',
      score: '205/7',
    },
  ];

  it('numbers an over one above the prefix its deliveries carry', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch(feedPage);

    const feed = await getApiMatchFeed('12WY', { minBalls: 1, maxPages: 1 });

    // The upstream's 59.6 is the 60th over. A card numbered 59 would sit above the balls
    // of over 60 and show the wrong figures for them.
    assert.equal(feed.overs[0].over, 60);
    assert.equal(feed.balls[0].over, 59);
    assert.deepEqual(feed.overs[0].balls, ['1', '0', '0', '0', '0', '0']);
    assert.equal(feed.overs[0].runs, 1);
    assert.equal(feed.overs[0].score, '205/7');
    assert.equal(feed.overs[0].bowler?.name, 'Manav Suthar');
    assert.equal(feed.overs[0].batsmen.length, 2);
  });

  it('carries the running score and innings onto each delivery', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch(feedPage);

    const feed = await getApiMatchFeed('12WY', { minBalls: 1, maxPages: 1 });

    assert.equal(feed.balls[0].scoreAfter, '205/7');
    assert.equal(feed.balls[0].inning, 1);
  });

  it('reports a cursor and stops when a page repeats itself', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch(feedPage);

    // minBalls is beyond what the stub can supply, so the walk only ends by
    // running out of new rows — the guard that keeps paging from spinning.
    const feed = await getApiMatchFeed('12WY', { minBalls: 99, maxPages: 4 });

    assert.equal(feed.exhausted, true);
    assert.equal(feed.oldest, '1787650674733');
  });
});

// --- follow-ons in the match list ---------------------------------------------
//
// The list's four innings scores are in batting order. Rows as /matches/live served
// them on 2026-10-21, trimmed to the fields the innings are read from.

const feedNames = (teams: Record<string, string>) =>
  ({
    t: new Map(Object.entries(teams).map(([k, sn]) => [k, { key: k, name: sn, shortName: sn }])),
    v: new Map(),
    s: new Map(),
    p: new Map(),
    u: new Map(),
  }) as Parameters<typeof toMatch>[2];

const sides = (m: Match) =>
  [m.homeTeam, m.awayTeam].map((t) =>
    (m.scorecard?.innings ?? [])
      .filter((i) => i.teamId === t.id)
      .map((i) => `${i.runs}/${i.wickets}${i.phase === 'CURRENT' ? '*' : ''}`)
      .join(' & ')
  );

describe('follow-ons in the match list', () => {
  const row = { statusCode: '', startTime: 1792310400000, venueKey: 'V', seriesKey: 'S', format: 'Test' };

  it('puts a live follow-on innings on the side that followed on', () => {
    const m = toMatch(
      '10MR',
      {
        ...row,
        packedState: 42,
        statusCode: '$d',
        team1Key: 'P',
        team2Key: 'Q',
        currentInnings: 4,
        firstInningsScore: '!425/9(127.1',
        secondInningsScore: '99/10(42.3',
        thirdInningsScore: '50/1(17.0',
        statusText: 'Tea Break',
      },
      feedNames({ P: 'SA', Q: 'AUS' })
    );
    assert.deepEqual(sides(m), ['425/9', '99/10 & 50/1*']);
  });

  it('leaves a normal fourth innings where it is', () => {
    const m = toMatch(
      '133Z',
      {
        ...row,
        packedState: 30,
        statusCode: '$l',
        team1Key: '3L',
        team2Key: '3K',
        currentInnings: 6,
        firstInningsScore: '!440/6(110.0',
        secondInningsScore: '339/10(105.1',
        thirdInningsScore: '!262/5(51.3',
        fourthInningsScore: '30/3(15.0',
        statusText: 'Stumps',
      },
      feedNames({ '3L': 'A', '3K': 'B' })
    );
    assert.deepEqual(sides(m), ['440/6 & 262/5', '339/10 & 30/3*']);
  });

  it('reads an innings win and drops the 0/0 nobody batted', () => {
    const m = toMatch(
      '146W',
      {
        ...row,
        packedState: 46,
        team1Key: 'GJ',
        team2Key: 'H3',
        currentInnings: 4,
        firstInningsScore: '404/10(129.3',
        secondInningsScore: '225/10(84.1',
        thirdInningsScore: '143/10(58.3',
        fourthInningsScore: '0/0(0.0',
        statusText: 'KER won by an innings and 36 runs',
      },
      feedNames({ GJ: 'KER', H3: 'ODSA' })
    );
    assert.deepEqual(sides(m), ['404/10', '225/10 & 143/10']);
  });

  it('reads a chase after a follow-on from the result', () => {
    const m = toMatch(
      '1471',
      {
        ...row,
        packedState: 46,
        team1Key: 'HC',
        team2Key: 'H0',
        currentInnings: 5,
        firstInningsScore: '456/10(152.5',
        secondInningsScore: '206/10(64.5',
        thirdInningsScore: '335/10(116.2',
        fourthInningsScore: '86/3(16.5',
        statusText: 'PUN won by 7 wickets',
      },
      feedNames({ HC: 'PUN', H0: 'CHG' })
    );
    assert.deepEqual(sides(m), ['456/10 & 86/3', '206/10 & 335/10']);
  });

  it('reads that chase while it is on', () => {
    const m = toMatch(
      '1471',
      {
        ...row,
        packedState: 42,
        team1Key: 'HC',
        team2Key: 'H0',
        currentInnings: 5,
        firstInningsScore: '456/10(152.5',
        secondInningsScore: '206/10(64.5',
        thirdInningsScore: '335/10(116.2',
        fourthInningsScore: '50/2(9.0',
      },
      feedNames({ HC: 'PUN', H0: 'CHG' })
    );
    assert.deepEqual(sides(m), ['456/10 & 50/2*', '206/10 & 335/10']);
  });

  it('keeps the sides alternating on a win by runs', () => {
    const m = toMatch(
      '14R1',
      {
        ...row,
        packedState: 46,
        team1Key: '1CJ',
        team2Key: '1CN',
        currentInnings: 6,
        firstInningsScore: '201/10(71.0',
        secondInningsScore: '250/10(63.0',
        thirdInningsScore: '323/10(79.2',
        fourthInningsScore: '264/10(72.5',
        statusText: 'KHU won by 10 runs',
      },
      feedNames({ '1CJ': 'KHU', '1CN': 'CHT' })
    );
    assert.deepEqual(sides(m), ['201/10 & 323/10', '250/10 & 264/10']);
  });
});

// --- an innings closed by mistake -----------------------------------------------
//
// 15P9 on 2026-12-28: closed at 149/5, then played on. The second innings stayed listed at 0/0
// and the stand at the crease stayed at 7.

const MIT = {
  teamKey: '1L2',
  total: '226/5(267',
  extras: '0.4.6.0.0',
  batting: [
    '9MV.12.11.2.0.21.30.2.9I9.MXN/-/',
    'G1Q.20.14.2.1.32.37.5.9I9/-/',
    'QD9.8.25.1.0.84.62.1.5XS/-/',
    'R0B.93.132.10.2/-',
    'BH8.0.1.0.0.91.62.5.AZ8/-/',
    '9T5.39.41.1.3.179.142.2.9LY.4QP/-/',
    '7MU.44.43.5.1/-',
  ],
  partnerships: [
    '9MV.12.11.G1Q.15.10.30.21',
    'G1Q.5.4.QD9.0.7.7.11',
    'QD9.8.18.R0B.16.34.25.52',
    'R0B.0.6.BH8.0.1.0.7',
    'R0B.40.47.9T5.39.41.80.88',
    'R0B.4.5.7MU.3.4.7.9',
  ],
};
const KA = { teamKey: '1L3', total: '0/0(0', batting: ['MXN/-', '5XS/-'] };

const oneDay = (over: Partial<Parameters<typeof toMatch>[1]> = {}) =>
  toMatch(
    '15P9',
    {
      team1Key: '1L2',
      team2Key: '1L3',
      seriesKey: 'S',
      venueKey: 'V',
      format: 'List A',
      packedState: 5,
      currentInnings: 1,
      firstInningsScore: '226/5(44.3',
      secondInningsScore: '0/0(0.0',
      startTime: 1798432200000,
      ...over,
    },
    feedNames({ '1L2': 'MIT', '1L3': 'KA' })
  );

describe('an innings the upstream closed by mistake', () => {
  it('leaves no chase in the match list', () => {
    const m = oneDay();
    assert.deepEqual(sides(m), ['226/5*', '']);
    assert.equal(liveEquation(m)?.target, null);
  });

  it('leaves the first innings in play on the card', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([MIT, KA]);
    const m = oneDay();
    const card = settleCard(await getApiScorecard('15P9', { status: 'LIVE' }), m.scorecard?.innings);
    const eq = liveEquation(m, card, { target: 150, balls: 300 });
    assert.equal(eq?.battingTeam.shortName, 'MIT');
    assert.equal(eq?.crr?.toFixed(2), '5.08');
    assert.equal(eq?.rrr, null);
    assert.equal(card[1].notStarted, true);
  });

  it('still opens a real chase before its first ball', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([{ ...MIT, total: '260/5(300' }, KA]);
    const m = oneDay({ currentInnings: 2, firstInningsScore: '260/5(50.0' });
    const card = settleCard(await getApiScorecard('15P9', { status: 'LIVE' }), m.scorecard?.innings);
    assert.equal(equationSentence(liveEquation(m, card)!), 'KA need 261 runs from 300 balls');
  });

  it('keeps forfeited innings, which are blank but played', () => {
    const m = oneDay({
      format: 'Test',
      packedState: 42,
      currentInnings: 6,
      firstInningsScore: '!300/5(80.0',
      secondInningsScore: '!0/0(0.0',
      thirdInningsScore: '!0/0(0.0',
      fourthInningsScore: '50/2(12.0',
    });
    const innings = m.scorecard?.innings ?? [];
    assert.equal(innings.length, 4);
    assert.equal(settleCard(innings, innings), innings);
  });

  it('brings a frozen stand up to the score', async (t) => {
    t.after(() => mock.restoreAll());
    stubFetch([MIT]);
    const [inn] = await getApiScorecard('15P9', { status: 'LIVE' });
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.runs, p?.balls], [84, 88]);
    assert.deepEqual([p?.a.runs, p?.a.balls, p?.b.runs, p?.b.balls], [37, 45, 44, 43]);
    assert.deepEqual(inn.partnerships?.slice(0, 5).map((s) => s.runs), [30, 7, 25, 0, 80]);
  });

  it('adds the stand at the crease when the upstream stops listing them', async (t) => {
    t.after(() => mock.restoreAll());
    // Verbatim, 1 wicket on: four balls into the seventh stand with six listed.
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b.replace('R0B.93.132', 'R0B.94.133')))
      .concat('FPR.4.3.1.0/-', '6JP/-');
    stubFetch([{ ...MIT, total: '231/6(273', batting }]);
    const [inn] = await getApiScorecard('15P9', { status: 'LIVE' });
    assert.deepEqual(inn.partnerships?.slice(-2).map((s) => [s.runs, s.balls]), [[84, 90], [5, 4]]);
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.a.name, p?.a.runs, p?.a.balls, p?.b.name, p?.b.runs, p?.b.balls], ['R0B', 1, 1, 'FPR', 4, 3]);

    // Off the wicket ball itself there is no stand yet.
    stubFetch([{ ...MIT, total: '226/6(269', batting }]);
    const [fallen] = await getApiScorecard('15P9', { status: 'LIVE' });
    assert.equal(creaseContext([fallen]).partnership, null);
  });

  it('keeps up when more wickets fall with the stands still unlisted', async (t) => {
    t.after(() => mock.restoreAll());
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b.replace('R0B.93.132', 'R0B.97.139')))
      .concat('FPR.6.7.1.0.281.236.1.GN/-/', '6JP.1.4.0.0/-', 'FPV/-');
    stubFetch([{ ...MIT, total: '238/7(285', batting }]);
    const [inn] = await getApiScorecard('15P9', { status: 'LIVE' });
    assert.deepEqual(inn.partnerships?.slice(5).map((s) => [s.runs, s.balls]), [[84, 90], [10, 12], [2, 4]]);
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.a.name, p?.b.name, p?.b.runs], ['R0B', '6JP', 1]);
  });

  it('never gives a batter a negative share', async (t) => {
    t.after(() => mock.restoreAll());
    // A no-ball and a dot to the new batter: two faced, one ball of the over gone.
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b))
      .concat('FPR.0.2.0.0/-');
    stubFetch([{ ...MIT, total: '227/6(270', batting }]);
    const [inn] = await getApiScorecard('15P9', { status: 'LIVE' });
    const p = inn.partnerships?.at(-1);
    assert.deepEqual([p?.runs, p?.balls, p?.a.runs, p?.a.balls], [1, 1, 0, 0]);
  });

  it('brings it up to date once broken, too, and leaves an innings with a retirement alone', async (t) => {
    t.after(() => mock.restoreAll());
    const out = MIT.batting.map((b) => (b.startsWith('7MU') ? '7MU.44.43.5.1.267.226.1.AZ8/-/' : b));
    stubFetch([{ ...MIT, total: '230/6(270', batting: out, partnerships: [...MIT.partnerships, 'R0B.4.3.6JP.0.0.4.3'] }]);
    const [broken] = await getApiScorecard('15P9', { status: 'LIVE' });
    assert.deepEqual(broken.partnerships?.slice(-2).map((s) => s.runs), [84, 4]);

    stubFetch([{ ...MIT, batting: [...MIT.batting, '6JP.5.6.0.0.200.160.11/-/'] }]);
    const [retired] = await getApiScorecard('15P9', { status: 'LIVE' });
    assert.equal(retired.partnerships?.at(-1)?.runs, 7);
  });
});

describe('a batter who retired and came back', () => {
  it('leaves the stands as the upstream has them', async (t) => {
    t.after(() => mock.restoreAll());
    // A retires at 20 and resumes at 50; four stands, three wickets, nobody still marked retired.
    stubFetch([
      {
        teamKey: 'O',
        total: '100/3(100',
        batting: ['A.25.25.0.0.90.90.1.X/-/', 'B.30.30.0.0.50.50.1.X/-/', 'C.35.35.0.0.100.100.1.X/-/', 'D.10.10.0.0/-'],
        partnerships: ['A.10.10.B.10.10.20.20', 'B.20.20.C.10.10.30.30', 'C.20.20.A.15.15.40.40', 'C.5.5.D.5.5.10.10'],
      },
    ]);
    const [inn] = await getApiScorecard('R', { status: 'COMPLETED' });
    assert.deepEqual(inn.partnerships?.map((p) => p.runs), [20, 30, 40, 10]);
  });
});

describe('the first innings of a Test', () => {
  it('is not a lead over a side yet to bat', () => {
    const innings = [{ teamId: 'O', teamShortName: 'IND', runs: 319, wickets: 8, overs: 88, inningsNumber: 1 }];
    assert.equal(matchSituation(testMatch(), innings).margin, null);
  });
});

describe('a finished match result line', () => {
  it('waits out a stoppage the upstream left in place of the result', () => {
    assert.equal(resultText('Tea Break'), null);
    assert.equal(resultText('Stumps'), null);
    assert.equal(resultText(''), null);
  });

  it('keeps real results, rain-affected ones too', () => {
    assert.equal(resultText('SA won by an innings and 31 runs'), 'SA won by an innings and 31 runs');
    assert.equal(resultText('Match abandoned due to rain'), 'Match abandoned due to rain');
    assert.equal(resultText('Match drawn'), 'Match drawn');
  });
});
