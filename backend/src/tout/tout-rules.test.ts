import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayRange, ledger, sizeError, undoReason, warnError, warning } from './tout-rules';

/** TOUT-1: the pure rules (no database). */

test('L1 ledger: carried over = carried in + received - used; carried in = the day before\'s carried over; over-use goes negative', () => {
  const rows = ledger([
    { date: '2026-12-01', received: 50, used: 20, usedKobo: 0 },
    { date: '2026-12-02', received: 0, used: 35, usedKobo: 0 },
    { date: '2026-12-03', received: 50, used: 10, usedKobo: 0 },
  ]);
  for (const r of rows) console.log(`  ${r.date}: in ${r.carriedIn} + ${r.received} - ${r.used} = ${r.carriedOver}`);
  assert.deepEqual(rows.map((r) => [r.carriedIn, r.carriedOver]), [[0, 30], [30, -5], [-5, 35]]);
});

test('L2 the banner: none above the level; "low" at or below it; "used up" at 0 and below, with the over count', () => {
  assert.equal(warning(11, 10), null);
  assert.deepEqual(warning(10, 10), { level: 'low', text: 'Ask Tout for a new batch: 10 left.' });
  assert.deepEqual(warning(0, 10), { level: 'used-up', text: 'Slots used up. Ask Tout for a new batch. Cash is still taken.' });
  assert.deepEqual(warning(-3, 10), { level: 'used-up', text: 'Slots used up: 3 over. Ask Tout for a new batch. Cash is still taken.' });
  assert.equal(warning(1, 0), null);
});

test('L3 the inputs: size 1-1000, warning 0-1000, whole numbers; an undo reason 3-300 characters; the day range', () => {
  assert.equal(sizeError(50), null);
  assert.ok(sizeError(0) && sizeError(1001) && sizeError(2.5) && sizeError('50'));
  assert.equal(warnError(0), null);
  assert.ok(warnError(-1) && warnError(1001));
  assert.deepEqual(undoReason('  Wrong batch  '), { reason: 'Wrong batch' });
  assert.ok('error' in undoReason('ab') && 'error' in undoReason(undefined) && 'error' in undoReason('x'.repeat(301)));
  assert.deepEqual(dayRange({}, '2026-12-15'), { from: '2026-11-15', to: '2026-12-15' });
  assert.deepEqual(dayRange({ from: '2026-01-01', to: '2026-04-02' }, '2026-12-15'), { from: '2026-01-01', to: '2026-04-02' });
  assert.ok('error' in dayRange({ from: '2026-01-01', to: '2026-04-03' }, '2026-12-15'));
});
