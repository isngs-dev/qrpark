import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, call, type TestApp } from '../test-support/app';
import { newKey, startCard } from '../test-support/payments';
import { as, makeTicket } from '../test-support/tickets';
import { SettlementService } from '../payments/settlement.service';

/**
 * TERM-1 step 3: card terminal payments in the admin reports. Their own line
 * everywhere, always inside the total (O4), and what the operator did with
 * each one ("Send again", "cancel anyway") for the admin to read.
 */

let t: TestApp;
let settlement: SettlementService;
let today: string;
const TERMINAL = `T${randomBytes(6).toString('hex')}`;

before(async () => {
  t = await bootTestApp();
  settlement = t.app.get(SettlementService);
});
after(() => t?.close());
beforeEach(async () => {
  t.terminal.reset();
  await t.prisma.payment.updateMany({ where: { siteId: t.siteId, status: 'PENDING' }, data: { status: 'ABANDONED' } });
  await t.prisma.gate.update({ where: { id: t.boothGateId }, data: { cardTerminalId: TERMINAL, cardTerminalName: 'Booth terminal' } });
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalCustomerCode: 'CUS_test1', terminalPaymentsEnabled: true, paymentWindowMinutes: 5 } });
  const [d] = await t.prisma.$queryRawUnsafe<Array<{ d: string }>>(`SELECT to_char(now() AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS d`);
  today = d.d;
});

const booth = () => t.users.booth.id;
const admin = async (path: string) => call(t, 'GET', path, { token: await t.accessToken(t.users.admin.id) });
const finance = async () => (await admin(`/admin/reports/finance?from=${today}&to=${today}`)).body;
const row = (id: string) => t.prisma.payment.findUniqueOrThrow({ where: { id } });
const age = (id: string, s: number) =>
  t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = created_at - make_interval(secs => $1), terminal_pushed_at = terminal_pushed_at - make_interval(secs => $1) WHERE id = $2::uuid`, s, id);

async function sent() {
  const ticket = await makeTicket(t);
  const res = await as(t, booth(), 'POST', '/payments/terminal', { ticketId: ticket.id, idempotencyKey: newKey() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { ticket, payment: await row(res.body.id) };
}
async function paid() {
  const made = await sent();
  t.terminal.pay(made.payment);
  await settlement.verifyAndApply(made.payment.reference);
  assert.equal((await row(made.payment.id)).status, 'SUCCESS');
  return made;
}

type Money = { count: number; kobo: number };
type Split = { cash: Money; card: Money; transfer: Money; terminal: Money; total: Money };

test('R1 Finance and Dashboard: a terminal payment has its own figure, never the card one, in every split and in every total', async () => {
  const before = await finance();
  const { ticket } = await paid();
  const cashTicket = await makeTicket(t);
  assert.equal((await as(t, booth(), 'POST', '/payments/cash', { ticketId: cashTicket.id, idempotencyKey: newKey() })).status, 201);
  const f = await finance();

  assert.deepEqual(f.total.terminal, { count: before.total.terminal.count + 1, kobo: before.total.terminal.kobo + ticket.feeKobo });
  assert.deepEqual(f.total.card, before.total.card);
  assert.deepEqual(f.total.total, { count: before.total.total.count + 2, kobo: before.total.total.kobo + ticket.feeKobo + cashTicket.feeKobo });

  // The total is what the database itself says was paid, whatever the methods are.
  const [db] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint; kobo: bigint }>>(
    `SELECT COUNT(*) AS n, SUM(amount_kobo) AS kobo FROM payment WHERE site_id = $1::uuid AND status = 'SUCCESS' AND ticket_id IS NOT NULL
        AND paid_at >= ($2::date)::timestamp AT TIME ZONE 'Africa/Lagos'`,
    t.siteId, today,
  );
  assert.deepEqual(f.total.total, { count: Number(db.n), kobo: Number(db.kobo) });

  const splits: Array<[string, Split]> = [
    ['day', f.byDay.at(-1)],
    ['booth', f.byBooth.find((b: { booth: { id: string } }) => b.booth.id === t.boothGateId)],
    ['operator', f.byOperator.find((o: { operator: { id: string } }) => o.operator.id === booth())],
    ['trend', f.trend.buckets.at(-1)],
  ];
  for (const [name, s] of splits) {
    assert.deepEqual(s.terminal, f.total.terminal, name);
    assert.deepEqual(s.total, f.total.total, name);
  }
  for (const [name, rows] of [['hour', f.byHour], ['vehicle type', f.byCategory]] as Array<[string, Split[]]>) {
    assert.equal(rows.reduce((a, s) => a + s.terminal.kobo, 0), f.total.terminal.kobo, name);
    assert.equal(rows.reduce((a, s) => a + s.total.kobo, 0), f.total.total.kobo, name);
  }
  assert.deepEqual(f.previous.total.terminal, { count: 0, kobo: 0 });
  assert.deepEqual(f.passes.terminal, { count: 0, kobo: 0 });
  assert.equal(f.combined.kobo, f.total.total.kobo + f.passes.total.kobo);

  const d = (await admin(`/admin/reports/dashboard?day=${today}`)).body;
  assert.deepEqual(d.revenue, f.total);
});

test('R2 money that arrived twice is listed apart and sends the admin to E-Parking Solution\'s dashboard, not to Pay online\'s', async () => {
  const { ticket, payment } = await sent();
  await t.prisma.payment.update({ where: { id: payment.id }, data: { status: 'ABANDONED' } });
  assert.equal((await as(t, booth(), 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() })).status, 201);
  t.terminal.pay(payment);
  await settlement.verifyEnded(payment.reference);
  assert.equal((await row(payment.id)).status, 'DUPLICATE');
  const f = await finance();
  const d = f.duplicates.find((x: { reference: string }) => x.reference === payment.reference);
  assert.deepEqual([d.provider, d.method], ['PAYSTACK_TERMINAL', 'TERMINAL']);
  assert.equal(d.note, 'Not revenue: refund it in the E-Parking Solution Paystack dashboard.');
});

test('R3 the transactions list filters by Card terminal; the ticket shows the terminal, the mode, each send and "cancel anyway"', async () => {
  const good = await paid();
  const list = await admin(`/admin/reports/transactions?from=${today}&to=${today}&method=TERMINAL`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.rows.some((r: { id: string }) => r.id === good.ticket.id));
  assert.ok(list.body.rows.every((r: { paymentMethod: string }) => r.paymentMethod === 'TERMINAL'));
  assert.equal((await admin(`/admin/reports/transactions?from=${today}&to=${today}&method=ONLINE`)).status, 400);

  const { ticket, payment } = await sent();
  await age(payment.id, 70);
  assert.equal((await as(t, booth(), 'POST', `/payments/${payment.id}/terminal/resend`, {})).status, 200);
  t.terminal.silent = true;
  assert.equal((await as(t, booth(), 'POST', `/payments/${payment.id}/cancel`, {})).status, 503);
  assert.equal((await as(t, booth(), 'POST', `/payments/${payment.id}/cancel`, { force: true })).body.outcome, 'CANCELLED');

  const res = await admin(`/admin/reports/transactions/${ticket.id}`);
  const p = res.body.payments[0];
  assert.deepEqual([p.method, p.provider, p.status, p.forced, p.countedAsRevenue], ['TERMINAL', 'PAYSTACK_TERMINAL', 'ABANDONED', true, false]);
  assert.deepEqual([p.terminal.terminalId, p.terminal.mode, p.terminal.sendAgainAt.length], [TERMINAL, 'test', 1]);
  const [resent] = await t.prisma.$queryRawUnsafe<{ at: Date }[]>(
    `SELECT occurred_at AS at FROM audit_log WHERE action = 'PAYMENT_TERMINAL_RESENT' AND target_id = $1`, payment.id);
  assert.equal(new Date(p.terminal.sendAgainAt[0]).getTime(), resent.at.getTime(), 'the time of Send again, not of the cancel');
  assert.ok(p.terminal.lastSentAt);
  // Paystack's own identifiers stay on the server.
  const stored = await row(payment.id);
  const text = JSON.stringify(res.body);
  for (const secret of [stored.gatewayReference, stored.terminalOfflineRef, stored.terminalRequestId]) assert.ok(secret && !text.includes(secret));

  const cancelled = (await finance()).cancelled.find((x: { reference: string }) => x.reference === payment.reference);
  assert.deepEqual([cancelled.method, cancelled.provider, cancelled.forced], ['TERMINAL', 'PAYSTACK_TERMINAL', true]);
  const csv = await call(t, 'GET', `/admin/reports/finance?from=${today}&to=${today}&format=csv`, { token: await t.accessToken(t.users.admin.id) });
  const csvText = typeof csv.body === 'string' ? csv.body : JSON.stringify(csv.body);
  const line = csvText.split(/\r?\n|\\r\\n/).find((l) => l.includes(payment.reference));
  assert.match(line ?? '', /TERMINAL,CANCELLED,no,.*Cancelled anyway: Paystack or the terminal did not answer/);
});

test('R4 another payment\'s detail has no terminal part', async () => {
  const ticket = await makeTicket(t);
  assert.equal((await startCard(t, booth(), { ticketId: ticket.id })).status, 201);
  assert.equal((await admin(`/admin/reports/transactions/${ticket.id}`)).body.payments[0].terminal, null);
});

test('R5 the attention list names the right dashboard for a terminal payment, never Monnify', async () => {
  const { payment } = await sent();
  Object.assign(t.terminal.request(payment), { paid: true, status: 'success', pending_amount: 0, amount: payment.amountKobo - 100 });
  await settlement.verifyAndApply(payment.reference);
  const r = (await admin('/admin/payments/attention')).body.find((x: { id: string }) => x.id === payment.id);
  assert.ok(r, 'on the list');
  assert.match(r.text, /E-Parking Solution Paystack/);
  assert.doesNotMatch(r.text, /Monnify/);
});
