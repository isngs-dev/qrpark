import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverage, nextDay } from './pass-coverage';

/**
 * PASS-3: what a gate says about a pass's dates (pass-coverage.ts). Pure.
 * The decision to let a car in is the database's (pass_valid_on); these
 * prove the words: validUntil, validFrom, and the end date included.
 */

const P = (startDate: string, endDate: string) => ({ startDate, endDate });

test('end date inclusive: valid ON the last day, not the day after', () => {
  const periods = [P('2026-12-09', '2027-01-08')];
  assert.deepEqual(coverage(periods, '2027-01-08'), { validToday: true, validUntil: '2027-01-08', validFrom: null });
  assert.deepEqual(coverage(periods, '2027-01-09'), { validToday: false, validUntil: '2027-01-08', validFrom: null });
  assert.equal(coverage(periods, '2026-12-09').validToday, true, 'the first day');
});

test('a chain of two advance renewals: valid until the end of the LAST one', () => {
  // Paid 9 Dec (1 month), renewed twice in advance: each starts the day after the latest end.
  const periods = [P('2026-12-09', '2027-01-08'), P('2027-01-09', '2027-02-08'), P('2027-02-09', '2027-03-08')];
  for (const today of ['2026-12-09', '2027-01-08', '2027-01-09', '2027-02-20', '2027-03-08']) {
    assert.deepEqual(coverage(periods, today), { validToday: true, validUntil: '2027-03-08', validFrom: null }, today);
  }
  // Order of the rows does not matter.
  assert.equal(coverage([...periods].reverse(), '2026-12-20').validUntil, '2027-03-08');
  assert.equal(coverage(periods, '2027-03-09').validToday, false);
});

test('a gap between two periods: valid until the end of the CURRENT run; in the gap, not valid, with the next start', () => {
  const periods = [P('2026-12-01', '2026-12-31'), P('2027-01-10', '2027-02-09')];
  assert.deepEqual(coverage(periods, '2026-12-20'), { validToday: true, validUntil: '2026-12-31', validFrom: null }, 'never the later period');
  assert.deepEqual(coverage(periods, '2027-01-05'), { validToday: false, validUntil: '2026-12-31', validFrom: '2027-01-10' });
  assert.deepEqual(coverage(periods, '2027-01-10'), { validToday: true, validUntil: '2027-02-09', validFrom: null });
});

test('nothing paid: not valid, no dates; a future period only: valid from its start', () => {
  assert.deepEqual(coverage([], '2026-12-09'), { validToday: false, validUntil: null, validFrom: null });
  assert.deepEqual(coverage([P('2027-01-01', '2027-01-31')], '2026-12-09'), { validToday: false, validUntil: null, validFrom: '2027-01-01' });
});

test('nextDay crosses months, years and 29 February', () => {
  assert.equal(nextDay('2027-01-31'), '2027-02-01');
  assert.equal(nextDay('2026-12-31'), '2027-01-01');
  assert.equal(nextDay('2028-02-28'), '2028-02-29');
  assert.equal(nextDay('2027-02-28'), '2027-03-01');
});
