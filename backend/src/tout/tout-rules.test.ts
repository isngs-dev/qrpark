import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayDate, dayRange, dayRows, ledger, sizeError, slotLabel, strips, undoReason, warnError, warning } from './tout-rules';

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

test('L4 day-wise rows (TOUT-2): total = tickets + passes; the Tout fields null before the first batch\'s day, never 0', () => {
  const z = { count: 0, kobo: 0 };
  const rows = dayRows(
    [
      { date: '2026-12-10', tickets: { count: 2, kobo: 100000 }, passes: { count: 1, kobo: 1500000 } },
      { date: '2026-12-11', tickets: z, passes: z },
    ],
    ledger([{ date: '2026-12-11', received: 50, used: 0, usedKobo: 0 }]),
  );
  for (const r of rows) console.log(`  ${JSON.stringify(r)}`);
  assert.deepEqual(rows[0].total, { count: 3, kobo: 1600000 });
  assert.deepEqual([rows[0].carriedIn, rows[0].received, rows[0].used, rows[0].usedKobo, rows[0].carriedOver], [null, null, null, null, null]);
  assert.deepEqual([rows[1].carriedIn, rows[1].received, rows[1].used, rows[1].usedKobo, rows[1].carriedOver], [0, 50, 0, 0, 50]);
  assert.deepEqual(rows[1].total, z);
});

test('L5 TOUT-3: the strips (oldest first, counts only), the slot label, the day page\'s date', () => {
  const pool = [
    { seq: 1, size: 50, lo: 0, byDayEnd: true, receivedThisDay: false },
    { seq: 2, size: 50, lo: 50, byDayEnd: true, receivedThisDay: true },
    { seq: 3, size: 50, lo: 100, byDayEnd: false, receivedThisDay: false },
  ];
  // 45 taken before the day, 55 by its end: batch 1 gets 5 more and is full, batch 2 gets 5; batch 3 came later.
  assert.deepEqual(strips(pool, 45, 55), [
    { seq: 1, size: 50, receivedThisDay: false, usedBefore: 45, usedThisDay: 5, free: 0 },
    { seq: 2, size: 50, receivedThisDay: true, usedBefore: 0, usedThisDay: 5, free: 45 },
  ]);
  // A batch already full when the day began is not shown, unless it was given that day.
  assert.deepEqual(strips(pool, 60, 60).map((s) => s.seq), [2]);
  // Over-use: more taken than given; the boxes stop at the batch's size.
  assert.deepEqual(strips(pool.slice(0, 1), 48, 53), [{ seq: 1, size: 50, receivedThisDay: false, usedBefore: 48, usedThisDay: 2, free: 0 }]);
  assert.equal(slotLabel(3, 5), '3·5');
  assert.equal(slotLabel(null, null), null);
  assert.deepEqual(dayDate({}, '2026-12-16'), { date: '2026-12-16' });
  assert.deepEqual(dayDate({ date: '2026-12-15' }, '2026-12-16'), { date: '2026-12-15' });
  assert.ok('error' in dayDate({ date: '2026-12-17' }, '2026-12-16'));
  assert.ok('error' in dayDate({ date: '2026-02-30' }, '2026-12-16'));
});
