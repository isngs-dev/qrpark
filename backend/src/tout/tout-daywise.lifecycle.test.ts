import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp } from '../test-support/app';
import { as } from '../test-support/tickets';
import { batchAt, cardAt, cashAt, passCashAt } from '../test-support/tout';

/**
 * TOUT-2: day-wise cash, always shown (.evidence/TOUT-2-plan.md, approved 2026-12-15). Real
 * Postgres; a site of its own with no batch at the start; payments at fixed instants (Lagos is
 * UTC+1: midnight Lagos is 23:00Z). Tests run in order: D1-D3 with no batch, then the first batch.
 *   D1 no batch: every day of the range, ticket / pass / total cash, card never counted, Tout fields null
 *   D2 Lagos midnight, for the new numbers
 *   D3 the day rows add up to the monthly cash (same source)
 *   D4 "—" (null) before the first batch's day; numbers from it on; the ledger rule
 *   D5 pass cash with "include pass cash" off: in passes and total, not in used
 *   D6 the range rules are unchanged
 */

let t: TestApp;
const admin = (path: string) => as(t, t.users.admin.id, 'GET', path);
const TOUT = ['carriedIn', 'received', 'used', 'usedKobo', 'carriedOver'] as const;
type Money = { count: number; kobo: number };
type Day = { date: string; tickets: Money; passes: Money; total: Money } & Record<(typeof TOUT)[number], number | null>;

let fee = 0; // one ticket's fee (every test ticket has the same category)
let pass = 0; // one pass period's cash

const line = (d: Day) =>
  `  ${d.date}: tickets ${d.tickets.count}/${d.tickets.kobo}, passes ${d.passes.count}/${d.passes.kobo}, total ${d.total.count}/${d.total.kobo} | ` +
  TOUT.map((k) => `${k} ${d[k] === null ? '—' : d[k]}`).join(', ');

async function days(from: string, to: string) {
  const res = await admin(`/admin/tout/days?from=${from}&to=${to}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { message: string | null; from: string; to: string; days: Day[] };
}

before(async () => {
  t = await bootTestApp();
  fee = (await cashAt(t, '2026-12-10T09:00:00Z')).feeKobo; // Lagos 10 Dec 10:00
  await cashAt(t, '2026-12-10T10:00:00Z'); // Lagos 10 Dec 11:00
  pass = (await passCashAt(t, '2026-12-10T11:00:00Z')).kobo; // Lagos 10 Dec 12:00
  await cashAt(t, '2026-12-11T09:00:00Z'); // Lagos 11 Dec 10:00
  await cardAt(t, '2026-12-11T09:30:00Z'); // a card payment: never cash
  // 12 Dec: nothing.
  await passCashAt(t, '2026-11-30T22:59:59Z', 'Midnight Pass'); // Lagos 30 Nov 23:59:59
  await cashAt(t, '2026-11-30T23:00:00Z'); // Lagos 1 Dec 00:00:00
});
after(async () => {
  await t?.close();
});

test('D1 no batch: every day of the range with ticket, pass and total cash; a card payment is not cash; every Tout field null', async () => {
  const r = await days('2026-12-10', '2026-12-12');
  console.log(`  message: ${JSON.stringify(r.message)}, ${r.days.length} days`);
  for (const d of r.days) console.log(line(d));
  assert.equal(r.message, 'No batch recorded yet');
  assert.deepEqual(r.days.map((d) => d.date), ['2026-12-10', '2026-12-11', '2026-12-12']);
  const [d10, d11, d12] = r.days;
  assert.deepEqual([d10.tickets, d10.passes, d10.total], [{ count: 2, kobo: 2 * fee }, { count: 1, kobo: pass }, { count: 3, kobo: 2 * fee + pass }]);
  assert.deepEqual([d11.tickets, d11.passes, d11.total], [{ count: 1, kobo: fee }, { count: 0, kobo: 0 }, { count: 1, kobo: fee }]);
  assert.deepEqual([d12.tickets, d12.passes, d12.total], [{ count: 0, kobo: 0 }, { count: 0, kobo: 0 }, { count: 0, kobo: 0 }]);
  for (const d of r.days) for (const k of TOUT) assert.equal(d[k], null, `${d.date} ${k}`);
  const def = await admin('/admin/tout/days');
  assert.equal(def.status, 200);
  const [{ today }] = await t.prisma.$queryRawUnsafe<Array<{ today: string }>>(`SELECT lagos_today()::text AS today`);
  console.log(`  default call: ${def.body.days.length} days, ${def.body.days[0].date} .. ${def.body.days.at(-1).date} (Lagos today ${today}); Tout fields all null: ${def.body.days.every((d: Day) => TOUT.every((k) => d[k] === null))}`);
  assert.equal(def.body.days.length, 31);
  assert.equal(def.body.days.at(-1).date, today);
  assert.ok(def.body.days.every((d: Day) => TOUT.every((k) => d[k] === null)));
});

test('D2 Lagos midnight: 22:59:59Z is the old Lagos day, 23:00:00Z the new one (ticket and pass cash)', async () => {
  const r = await days('2026-11-30', '2026-12-01');
  for (const d of r.days) console.log(line(d));
  assert.deepEqual(r.days.map((d) => [d.date, d.tickets.count, d.passes.count]), [['2026-11-30', 0, 1], ['2026-12-01', 1, 0]]);
});

test('D3 the day rows add up to the monthly cash, month by month (the same cash payments)', async () => {
  const r = await days('2026-11-01', '2026-12-31');
  const months = (await admin('/admin/tout/months?year=2026')).body.months as Array<{ month: string; tickets: Money; passes: Money }>;
  for (const month of ['2026-11', '2026-12']) {
    const sum = (k: 'tickets' | 'passes') =>
      r.days.filter((d) => d.date.startsWith(month)).reduce((a, d) => ({ count: a.count + d[k].count, kobo: a.kobo + d[k].kobo }), { count: 0, kobo: 0 });
    const m = months.find((x) => x.month === month)!;
    console.log(`  ${month}: days tickets ${JSON.stringify(sum('tickets'))} passes ${JSON.stringify(sum('passes'))} | monthly tickets ${JSON.stringify(m.tickets)} passes ${JSON.stringify(m.passes)}`);
    assert.deepEqual(sum('tickets'), m.tickets, month);
    assert.deepEqual(sum('passes'), m.passes, month);
  }
});

test('D4 the first batch: Tout fields null ("—") before its day, numbers from it on; carried over = carried in + received - used', async () => {
  await batchAt(t, 1, '2026-12-11T12:00:00Z'); // Lagos 11 Dec 13:00, 50 slots, pass cash not included
  await cashAt(t, '2026-12-11T11:00:00Z'); // Lagos 12:00: before the batch, not counted for Tout
  await cashAt(t, '2026-12-11T13:00:00Z'); // Lagos 14:00: after it
  const r = await days('2026-12-10', '2026-12-12');
  console.log(`  message: ${JSON.stringify(r.message)}`);
  for (const d of r.days) console.log(line(d));
  assert.equal(r.message, null);
  const [d10, d11, d12] = r.days;
  for (const k of TOUT) assert.equal(d10[k], null, `10 Dec ${k}`);
  assert.deepEqual(TOUT.map((k) => d11[k]), [0, 50, 1, fee, 49]);
  assert.equal(d11.tickets.count, 3, 'all ticket cash of 11 Dec, before and after the batch');
  assert.deepEqual(TOUT.map((k) => d12[k]), [49, 0, 0, 0, 49]);
  const all = (await days('2026-11-01', '2026-12-31')).days;
  const numbered = all.filter((d) => d.carriedIn !== null);
  assert.ok(all.filter((d) => d.date < '2026-12-11').every((d) => TOUT.every((k) => d[k] === null)), 'null on every day before the first batch');
  assert.ok(numbered.every((d) => TOUT.every((k) => typeof d[k] === 'number')), 'numbers on every day from it');
  for (let i = 0; i < numbered.length; i++) {
    assert.equal(numbered[i].carriedOver, numbered[i].carriedIn! + numbered[i].received! - numbered[i].used!, numbered[i].date);
    if (i > 0) assert.equal(numbered[i].carriedIn, numbered[i - 1].carriedOver, numbered[i].date);
  }
  console.log(`  61 days: ${all.length - numbered.length} with "—", ${numbered.length} with numbers (from ${numbered[0].date})`);
});

test('D5 pass cash with "include pass cash" off: in passes and total, not in used', async () => {
  await passCashAt(t, '2026-12-12T10:00:00Z', 'After Batch Pass'); // Lagos 12 Dec 11:00
  const d12 = (await days('2026-12-12', '2026-12-12')).days[0];
  console.log(line(d12));
  assert.deepEqual([d12.passes, d12.total], [{ count: 1, kobo: pass }, { count: 1, kobo: pass }]);
  assert.deepEqual([d12.used, d12.usedKobo, d12.carriedOver], [0, 0, 49]);
});

test('D6 the range rules are unchanged: at most 92 days, real dates, from not after to', async () => {
  const s = [
    (await admin('/admin/tout/days?from=2026-01-01&to=2026-04-03')).status,
    (await admin('/admin/tout/days?from=2026-02-30')).status,
    (await admin('/admin/tout/days?from=2026-12-12&to=2026-12-10')).status,
    (await admin('/admin/tout/days?from=2026-01-01&to=2026-04-02')).status,
  ];
  console.log(`  93 days ${s[0]}, 30 Feb ${s[1]}, from after to ${s[2]}, 92 days ${s[3]}`);
  assert.deepEqual(s, [400, 400, 400, 200]);
});
