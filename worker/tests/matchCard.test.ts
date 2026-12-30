// The scorecard decoder, pinned to real payloads. The packed strings have no field names in them, so
// reading the wrong slot gives figures that look plausible and are wrong: only the arithmetic of a real
// innings catches it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { equationSentence } from '../../frontend/lib/telemetry';
import { decodeCard, inningsRows } from '../src/match/card';
import { creaseContext, liveEquation, settleCard, type InningsScore, type Match, type Names } from '../src/shared';

let body: unknown;
const serve = (next: unknown) => void (body = next);
// No names on purpose: an unresolved key reads as the key itself, never as `undefined`.
const NO_NAMES: Names = { t: new Map(), v: new Map(), s: new Map(), p: new Map() };
const read = (opts: Parameters<typeof decodeCard>[2] = {}) => decodeCard(inningsRows(body), NO_NAMES, opts);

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

describe('fall of wickets', () => {
  it('reads the team score at each dismissal, balls before runs', () => {
    serve([IND_INNINGS, SL_INNINGS]);

    const [ind, sl] = read();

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

  it('numbers wickets in the order they fell, not batting order', () => {
    serve([IND_INNINGS]);

    const [ind] = read();

    // The card lists Rahul second and he was out first.
    assert.equal(ind.fallOfWickets?.[0].name, 'AK');
    assert.equal(ind.fallOfWickets?.[0].playerRuns, 18);
  });

  it('skips a retirement, which is not a wicket', () => {
    // Dismissal code 11 is retired hurt: an innings that ended, no wicket taken.
    serve([
      {
        ...IND_INNINGS,
        total: '120/1(200',
        batting: ['15K.45.53.9.0.102.66.11.1JR/-/', 'AK.18.33.2.1.64.37.2.J4.FH/-/'],
      },
    ]);

    const [inn] = read();

    assert.equal(inn.fallOfWickets?.length, 1);
    assert.equal(inn.fallOfWickets?.[0].name, 'AK');
  });
});

describe('the batting record of a player yet to bat', () => {
  const yetToBat = (batting: string[]) => {
    serve([{ teamKey: 'O', total: '10/0(12', batting }]);
    const [inn] = read();
    return inn;
  };

  it('reads the average and strike rate after the slash', () => {
    const inn = yetToBat(['QVO.10.12.1.0/36.00-127.43', 'OQC/4.00-66.67']);

    assert.deepEqual(inn.yetToBat, [{ playerId: 'OQC', name: 'OQC', record: { average: 4, strikeRate: 66.67 } }]);
    assert.equal(inn.batting?.[0].runs, 10);
    assert.equal(inn.batting?.[0].strikeRate, 83.33);
  });

  it('has none for a debutant, an all-zero record or a card without the field', () => {
    const inn = yetToBat(['AAA/-', 'BBB/0.00-0.00', 'CCC', 'DDD/']);

    assert.deepEqual(inn.yetToBat, ['AAA', 'BBB', 'CCC', 'DDD'].map((id) => ({ playerId: id, name: id })));
  });

  it('keeps an average of 0 beside a strike rate', () => {
    const inn = yetToBat(['AAA/0.00-50.00']);

    assert.deepEqual(inn.yetToBat?.[0].record, { average: 0, strikeRate: 50 });
  });
});

describe('partnerships', () => {
  it('keeps the upstream figures rather than summing the two batsmen', () => {
    serve([IND_INNINGS, SL_INNINGS]);

    const [ind] = read();
    const first = ind.partnerships?.[0];

    assert.equal(first?.runs, 37);
    assert.equal(first?.balls, 64);
    assert.equal(first?.a.runs, 19);
    assert.equal(first?.b.runs, 18);
  });

  it('marks the last stand unbroken only while wickets remain', () => {
    serve([IND_INNINGS, SL_INNINGS]);

    const [ind, sl] = read();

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
  it('does not call a stand unbroken once one of its batters is out', () => {
    // The card on the wicket ball itself: 171/4, before the new pair have faced one.
    serve([{ ...SL_INNINGS, total: '171/4(270', partnerships: SL_INNINGS.partnerships.slice(0, -1) }]);

    const [inn] = read();

    assert.equal((inn.partnerships ?? []).some((p) => p.unbroken), false);
    assert.equal(creaseContext([inn]).partnership, null);
  });

  it('marks nothing unbroken in an all-out innings', () => {
    serve([{ ...IND_INNINGS, total: '503/10(828' }]);

    const [inn] = read();

    assert.equal((inn.partnerships ?? []).some((p) => p.unbroken), false);
  });
});

it('counts overs in the balls the format has', () => {
  serve([{ teamKey: 'P', total: '150/5(100', batting: [], bowling: ['BW1.30.20.0.2'] }]);
  const [inn] = read({ ballsPerOver: 5 });
  assert.deepEqual([inn.overs, inn.bowling?.[0].overs, inn.bowling?.[0].economy], [20, 4, 7.5]);
});

describe('the crease context', () => {
  it('reports the live stand and the wicket before it', () => {
    serve([IND_INNINGS, SL_INNINGS]);

    const innings = read();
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
  it('says nothing while the card is a wicket behind the score', () => {
    serve([IND_INNINGS, { ...SL_INNINGS, total: '205/5(360' }]);

    const innings = read();
    const { partnership, lastWicket } = creaseContext(innings);

    assert.equal(lastWicket, null);
    assert.equal(partnership, null);
  });
});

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

/** The match as the list has it: the first innings played on, no second one listed. */
const oneDay = (innings: InningsScore[] = [listed('1L2', 'MIT', 226, 5, 44.3, 'CURRENT')]): Match => ({
  id: '15P9',
  homeTeam: { id: '1L2', name: 'MIT', shortName: 'MIT', country: 'MIT' },
  awayTeam: { id: '1L3', name: 'KA', shortName: 'KA', country: 'KA' },
  series: { id: 'S', name: 'Cricket' },
  format: 'ODI',
  status: 'LIVE',
  venue: 'TBD',
  startTime: new Date(1798432200000).toISOString(),
  ballsPerOver: 6,
  ballsLimit: null,
  scorecard: { innings },
});
const listed = (teamId: string, teamShortName: string, runs: number, wickets: number, overs: number, phase: InningsScore['phase'], inningsNumber = 1) =>
  ({ teamId, teamShortName, runs, wickets, overs, phase, inningsNumber }) as InningsScore;

describe('an innings the upstream closed by mistake', () => {
  it('leaves the first innings in play on the card', () => {
    serve([MIT, KA]);
    const m = oneDay();
    const card = settleCard(read({ status: 'LIVE' }), m.scorecard?.innings);
    const eq = liveEquation(m, card, { target: 150, balls: 300 });
    assert.equal(eq?.battingTeam.shortName, 'MIT');
    assert.equal(eq?.crr?.toFixed(2), '5.08');
    assert.equal(eq?.rrr, null);
    assert.equal(card[1].notStarted, true);
  });

  it('still opens a real chase before its first ball', () => {
    serve([{ ...MIT, total: '260/5(300' }, KA]);
    const m = oneDay([listed('1L2', 'MIT', 260, 5, 50, 'COMPLETED'), listed('1L3', 'KA', 0, 0, 0, 'CURRENT')]);
    const card = settleCard(read({ status: 'LIVE' }), m.scorecard?.innings);
    assert.equal(equationSentence(liveEquation(m, card)!), 'KA need 261 runs from 300 balls');
  });

  it('brings a frozen stand up to the score', () => {
    serve([MIT]);
    const [inn] = read({ status: 'LIVE' });
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.runs, p?.balls], [84, 88]);
    assert.deepEqual([p?.a.runs, p?.a.balls, p?.b.runs, p?.b.balls], [37, 45, 44, 43]);
    assert.deepEqual(inn.partnerships?.slice(0, 5).map((s) => s.runs), [30, 7, 25, 0, 80]);
  });

  it('adds the stand at the crease when the upstream stops listing them', () => {
    // Verbatim, 1 wicket on: four balls into the seventh stand with six listed.
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b.replace('R0B.93.132', 'R0B.94.133')))
      .concat('FPR.4.3.1.0/-', '6JP/-');
    serve([{ ...MIT, total: '231/6(273', batting }]);
    const [inn] = read({ status: 'LIVE' });
    assert.deepEqual(inn.partnerships?.slice(-2).map((s) => [s.runs, s.balls]), [[84, 90], [5, 4]]);
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.a.name, p?.a.runs, p?.a.balls, p?.b.name, p?.b.runs, p?.b.balls], ['R0B', 1, 1, 'FPR', 4, 3]);

    // Off the wicket ball itself there is no stand yet.
    serve([{ ...MIT, total: '226/6(269', batting }]);
    const [fallen] = read({ status: 'LIVE' });
    assert.equal(creaseContext([fallen]).partnership, null);
  });

  it('keeps up when more wickets fall with the stands still unlisted', () => {
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b.replace('R0B.93.132', 'R0B.97.139')))
      .concat('FPR.6.7.1.0.281.236.1.GN/-/', '6JP.1.4.0.0/-', 'FPV/-');
    serve([{ ...MIT, total: '238/7(285', batting }]);
    const [inn] = read({ status: 'LIVE' });
    assert.deepEqual(inn.partnerships?.slice(5).map((s) => [s.runs, s.balls]), [[84, 90], [10, 12], [2, 4]]);
    const { partnership: p } = creaseContext([inn]);
    assert.deepEqual([p?.a.name, p?.b.name, p?.b.runs], ['R0B', '6JP', 1]);
  });

  it('never gives a batter a negative share', () => {
    // A no-ball and a dot to the new batter: two faced, one ball of the over gone.
    const batting = MIT.batting
      .map((b) => (b.startsWith('7MU') ? '7MU.44.45.5.1.269.226.2.9I9.2PU/-/' : b))
      .concat('FPR.0.2.0.0/-');
    serve([{ ...MIT, total: '227/6(270', batting }]);
    const [inn] = read({ status: 'LIVE' });
    const p = inn.partnerships?.at(-1);
    assert.deepEqual([p?.runs, p?.balls, p?.a.runs, p?.a.balls], [1, 1, 0, 0]);
  });

  it('brings it up to date once broken, too, and leaves an innings with a retirement alone', () => {
    const out = MIT.batting.map((b) => (b.startsWith('7MU') ? '7MU.44.43.5.1.267.226.1.AZ8/-/' : b));
    serve([{ ...MIT, total: '230/6(270', batting: out, partnerships: [...MIT.partnerships, 'R0B.4.3.6JP.0.0.4.3'] }]);
    const [broken] = read({ status: 'LIVE' });
    assert.deepEqual(broken.partnerships?.slice(-2).map((s) => s.runs), [84, 4]);

    serve([{ ...MIT, batting: [...MIT.batting, '6JP.5.6.0.0.200.160.11/-/'] }]);
    const [retired] = read({ status: 'LIVE' });
    assert.equal(retired.partnerships?.at(-1)?.runs, 7);
  });
});

describe('a batter who retired and came back', () => {
  it('leaves the stands as the upstream has them', () => {
    // A retires at 20 and resumes at 50; four stands, three wickets, nobody still marked retired.
    serve([
      {
        teamKey: 'O',
        total: '100/3(100',
        batting: ['A.25.25.0.0.90.90.1.X/-/', 'B.30.30.0.0.50.50.1.X/-/', 'C.35.35.0.0.100.100.1.X/-/', 'D.10.10.0.0/-'],
        partnerships: ['A.10.10.B.10.10.20.20', 'B.20.20.C.10.10.30.30', 'C.20.20.A.15.15.40.40', 'C.5.5.D.5.5.10.10'],
      },
    ]);
    const [inn] = read({ status: 'COMPLETED' });
    assert.deepEqual(inn.partnerships?.map((p) => p.runs), [20, 30, 40, 10]);
  });
});
