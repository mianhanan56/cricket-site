import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Team } from '../types';
import type { Rivalry, RivalryFormat, RivalryMeeting } from '../lib/api/rivalry';
import {
  defaultRivalryFormat,
  meetingMark,
  meetingsIn,
  pickedRivalryFormat,
  recordOf,
  recordTitle,
  rivalryFormats,
  scopeOf,
} from '../lib/rivalry';

const team = (id: string, name: string, shortName: string): Team => ({ id, name, shortName, country: name, logo: null });
const AUS = team('Q', 'Australia', 'AUS');
const ENG = team('S', 'England', 'ENG');

let n = 0;
const meet = (format: RivalryFormat, result: string | null, winnerKey: string | null = null): RivalryMeeting => ({
  key: `M${n++}`,
  format,
  date: '2025-01-01T00:00:00.000Z',
  result,
  winnerKey,
});

const rivalry = (meetings: RivalryMeeting[]): Rivalry => ({ teams: [AUS, ENG], meetings, leaders: {}, resultsReady: true });

describe('team rivalry', () => {
  const r = rivalry([
    meet('ODI', 'Australia won by 5 wickets', 'Q'),
    meet('ODI', 'England won by 20 runs', 'S'),
    meet('ODI', 'No result'),
    meet('Test', 'Match drawn'),
    meet('Test', 'Australia won by an innings and 12 runs', 'Q'),
    meet('T20I', null),
  ]);

  it('offers the formats they met in, Test first, and opens on the one they met in most', () => {
    assert.deepEqual(rivalryFormats(r), ['Test', 'ODI', 'T20I']);
    assert.equal(defaultRivalryFormat(r), 'ODI');
    assert.equal(defaultRivalryFormat(rivalry([meet('ODI', null), meet('Test', null)])), 'Test', 'a tie goes to Test');
    assert.equal(defaultRivalryFormat(rivalry([])), null);
  });

  it('reads the format slug: all, one they met in, or the default', () => {
    assert.equal(pickedRivalryFormat(r, 'all'), null);
    assert.equal(pickedRivalryFormat(r, 'test'), 'Test');
    assert.equal(pickedRivalryFormat(r, ''), 'ODI');
    assert.equal(pickedRivalryFormat(rivalry([meet('ODI', null)]), 'test'), 'ODI', 'never met in Tests');
    assert.equal(scopeOf(null), 'all');
    assert.equal(scopeOf('T20I'), 't20i');
  });

  it('counts wins either side, draws and results it cannot read', () => {
    assert.deepEqual(recordOf(r.meetings, ['Q', 'S']), { played: 6, wins: [2, 1], drawn: 2, unresolved: 1 });
    assert.deepEqual(recordOf(meetingsIn(r, 'ODI'), ['S', 'Q']), { played: 3, wins: [1, 1], drawn: 1, unresolved: 0 });
    const odd = recordOf([meet('ODI', 'Aus XI won by 3 runs')], ['Q', 'S']);
    assert.deepEqual([odd.wins, odd.unresolved], [[0, 0], 1], 'a name neither side goes by is never guessed');
  });

  it('says a Test record starts in 1950', () => {
    assert.equal(recordTitle('Test', meetingsIn(r, 'Test')), 'Tests since 1950');
    assert.equal(recordTitle(null, r.meetings), 'All formats since 1950');
    assert.equal(recordTitle('ODI', meetingsIn(r, 'ODI')), 'ODIs');
    assert.equal(recordTitle(null, meetingsIn(r, 'T20I')), 'All formats', 'no Tests among them');
  });

  it('marks each meeting with the winner or the kind of no-win', () => {
    assert.deepEqual(
      r.meetings.map((m) => meetingMark(m, r.teams)),
      ['AUS', 'ENG', 'NR', 'Draw', 'AUS', '—']
    );
    assert.equal(meetingMark(meet('ODI', 'Match tied'), r.teams), 'Tie');
  });
});
