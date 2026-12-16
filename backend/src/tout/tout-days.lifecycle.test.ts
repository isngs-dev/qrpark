import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp } from '../test-support/app';
import { as } from '../test-support/tickets';
import { batchAt, cashAt } from '../test-support/tout';

/**
 * TOUT-1: the daily record and the monthly totals at fixed instants (Lagos is UTC+1: midnight Lagos
 * is 23:00Z). Batches and payments are written by SQL in the past, on a site of their own.
 *   T6  midnight and month end in Lagos
 *   T8  a batch recorded in the middle of a day; carried over = carried in + received - used
 */

let t: TestApp;
const admin = (path: string) => as(t, t.users.admin.id, 'GET', path);

before(async () => {
  t = await bootTestApp();
  await batchAt(t, 1, '2025-12-30T12:00:00Z');
  await cashAt(t, '2025-12-31T22:59:59Z'); // Lagos 31 Dec 23:59:59
  await cashAt(t, '2025-12-31T23:00:00Z'); // Lagos 1 Jan 00:00:00
  await batchAt(t, 2, '2026-01-01T12:00:00Z'); // mid-day 1 Jan (Lagos 13:00)
  await cashAt(t, '2026-01-01T15:00:00Z'); // after it: batch 2
  await cashAt(t, '2026-01-31T22:59:59Z'); // Lagos 31 Jan
  await cashAt(t, '2026-01-31T23:00:00Z'); // Lagos 1 Feb
});
after(async () => {
  await t?.close();
});

test('T6 midnight and month end in Lagos: 22:59:59Z is the old day, 23:00:00Z the new one; months follow Lagos dates', async () => {
  const d = await admin('/admin/tout/days?from=2025-12-30&to=2026-01-02');
  assert.equal(d.status, 200, JSON.stringify(d.body));
  for (const r of d.body.days) console.log(`  ${r.date}: carried in ${r.carriedIn}, received ${r.received}, used ${r.used} (${r.usedKobo} kobo), carried over ${r.carriedOver}`);
  const used = Object.fromEntries(d.body.days.map((r: { date: string; used: number }) => [r.date, r.used]));
  assert.deepEqual(used, { '2025-12-30': 0, '2025-12-31': 1, '2026-01-01': 2, '2026-01-02': 0 });
  const y25 = (await admin('/admin/tout/months?year=2025')).body.months.find((m: { month: string }) => m.month === '2025-12');
  const y26 = (await admin('/admin/tout/months?year=2026')).body.months;
  const jan = y26.find((m: { month: string }) => m.month === '2026-01');
  const feb = y26.find((m: { month: string }) => m.month === '2026-02');
  console.log(`  months: 2025-12 tout ${y25.tout.count}, 2026-01 tout ${jan.tout.count}, 2026-02 tout ${feb.tout.count}; 2026-01 ticket cash ${jan.tickets.count} = ${jan.tickets.kobo} kobo`);
  assert.equal(y25.tout.count, 1);
  assert.equal(jan.tout.count, 3);
  assert.equal(feb.tout.count, 1);
  assert.equal(jan.tickets.count, 3);
  assert.equal(jan.tickets.kobo, jan.tout.kobo);
});

test('T8 a batch in the middle of a day, and carried over computed every day (never typed or stored)', async () => {
  const d = (await admin('/admin/tout/days?from=2025-12-30&to=2026-02-02')).body.days as Array<{ date: string; carriedIn: number; received: number; used: number; carriedOver: number }>;
  const day = (date: string) => d.find((r) => r.date === date)!;
  assert.deepEqual(day('2026-01-01'), { ...day('2026-01-01'), carriedIn: 49, received: 50, used: 2, carriedOver: 97 });
  assert.deepEqual(day('2026-02-01'), { ...day('2026-02-01'), carriedIn: 96, used: 1, carriedOver: 95 });
  for (let i = 0; i < d.length; i++) {
    assert.equal(d[i].carriedOver, d[i].carriedIn + d[i].received - d[i].used, d[i].date);
    if (i > 0) assert.equal(d[i].carriedIn, d[i - 1].carriedOver, d[i].date);
  }
  const b = (await as(t, t.users.admin.id, 'GET', '/admin/tout/batches')).body.batches;
  console.log(`  ${d.length} days checked; batch 1 used ${b[1].used}, batch 2 used ${b[0].used}; the database has no column for a count or a balance`);
  // TOUT-3: oldest first: all 5 counted payments fill batch 1's boxes; batch 2 (given 1 Jan) has none.
  assert.deepEqual(b.map((x: { seq: number; used: number }) => [x.seq, x.used]), [[2, 0], [1, 5]]);
  const cols = await t.prisma.$queryRawUnsafe<Array<{ column_name: string }>>(`SELECT column_name FROM information_schema.columns WHERE table_name = 'tout_batch' ORDER BY ordinal_position`);
  assert.ok(!cols.some((c) => /used|balance|carried|count$/.test(c.column_name) && c.column_name !== 'handed_over_count'), cols.map((c) => c.column_name).join(','));
});

test('T8b the range: at most 92 days; dates are checked', async () => {
  assert.equal((await admin('/admin/tout/days?from=2025-01-01&to=2025-12-31')).status, 400);
  assert.equal((await admin('/admin/tout/days?from=2026-02-30')).status, 400);
  assert.equal((await admin('/admin/tout/days?from=2026-01-05&to=2026-01-01')).status, 400);
  assert.equal((await admin('/admin/tout/months?year=26')).status, 400);
});
