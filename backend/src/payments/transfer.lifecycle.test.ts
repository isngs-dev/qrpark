import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, call, type TestApp } from '../test-support/app';
import { postWebhook, successData } from '../test-support/paystack';
import { monnifyAnswer } from '../test-support/monnify';
import { agePayment, clearPending, startCard } from '../test-support/payments';
import { as, makeTicket, newKey } from '../test-support/tickets';
import { SettlementService } from './settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { MONNIFY_LATE_UNTIL_MINUTES } from '../jobs/verify-schedule';

/**
 * TRANSFER-1: one Monnify checkout offering card and bank transfer ("Pay
 * online"), through the real app over HTTP with Monnify and Paystack faked
 * (no network). The method comes only from Monnify's verify answer; money not
 * ours to accept goes to the attention list, never PAID, never revenue.
 * Each test names the condition it proves. The two webhook tests are in
 * provider.lifecycle.test.ts, where the webhook tests run one at a time (the
 * public routes' per-address limit is shared across test files).
 */

let t: TestApp;
let settlement: SettlementService;
let jobs: ReconciliationService;
const MONNIFY_SECRET = randomBytes(16).toString('hex');
const saved = { provider: process.env.PAYMENT_PROVIDER, secret: process.env.MONNIFY_SECRET_KEY, ips: process.env.MONNIFY_WEBHOOK_IPS };

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  settlement = t.app.get(SettlementService);
  jobs = t.app.get(ReconciliationService);
  process.env.MONNIFY_SECRET_KEY = MONNIFY_SECRET;
  delete process.env.MONNIFY_WEBHOOK_IPS;
});
after(async () => {
  await t?.close();
  for (const [k, v] of [['PAYMENT_PROVIDER', saved.provider], ['MONNIFY_SECRET_KEY', saved.secret], ['MONNIFY_WEBHOOK_IPS', saved.ips]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(async () => {
  process.env.PAYMENT_PROVIDER = 'monnify';
  t.monnify.configured = true;
  t.paystack.configured = true;
  t.monnify.verifyAnswers.clear();
  t.paystack.verifyAnswers.clear();
  await clearPending(t, t.users.booth.id);
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { paymentWindowMinutes: 5, transferWindowMinutes: 15 } });
});

/** "Pay online" for a fresh ticket under the current PAYMENT_PROVIDER. */
async function payOnline() {
  const ticket = await makeTicket(t);
  const res = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const view = res.body as Record<string, unknown> & { id: string };
  const payment = await t.prisma.payment.findUniqueOrThrow({ where: { id: view.id } });
  return { ticket, payment, view };
}
const rows = async (paymentId: string, ticketId: string) => ({
  payment: await t.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } }),
  ticket: await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } }),
});
const answer = (p: { reference: string; amountKobo: number }, over: Record<string, unknown> = {}) =>
  t.monnify.verifyAnswers.set(p.reference, monnifyAnswer(p.reference, p.amountKobo, over));
const admin = async (method: string, path: string, body?: unknown) =>
  call(t, method, path, { token: await t.accessToken(t.users.admin.id), ...(body !== undefined ? { body } : {}) });

/** Ends a payment as a booth cancel does (ABANDONED, audited row not needed here). */
async function endIt(id: string, minutesAgo = 0) {
  await t.prisma.payment.update({ where: { id }, data: { status: 'ABANDONED' } });
  if (minutesAgo) {
    await t.prisma.$executeRawUnsafe(`UPDATE payment SET updated_at = now() - ($1 || ' minutes')::interval WHERE id = $2::uuid`, String(minutesAgo), id);
  }
}

// ------------------------------------------------------------------ start

test('Q1: under monnify, "Pay online" starts ONE Monnify checkout: method ONLINE, provider MONNIFY', async () => {
  const { payment, view } = await payOnline();
  assert.equal(payment.provider, 'MONNIFY');
  assert.equal(payment.method, 'ONLINE');
  assert.equal(view.method, 'ONLINE');
  assert.equal(view.attentionReason, null);
});

test('Q1: under paystack, "Pay online" is Paystack card only: method CARD, Monnify never called', async () => {
  process.env.PAYMENT_PROVIDER = 'paystack';
  const before = t.monnify.initCalls.length;
  const { payment } = await payOnline();
  assert.equal(payment.provider, 'PAYSTACK');
  assert.equal(payment.method, 'CARD');
  assert.equal(t.monnify.initCalls.length, before);
});

test('a repeat of the same idempotency key returns the same online payment, even once it is confirmed as TRANSFER', async () => {
  const ticket = await makeTicket(t);
  const key = newKey();
  const first = await startCard(t, t.users.booth.id, { ticketId: ticket.id, idempotencyKey: key });
  assert.equal(first.status, 201);
  const id = (first.body as { id: string }).id;
  const p = await t.prisma.payment.findUniqueOrThrow({ where: { id } });
  answer(p, { paymentMethod: 'ACCOUNT_TRANSFER' });
  await settlement.verifyAndApply(p.reference);
  const again = await startCard(t, t.users.booth.id, { ticketId: ticket.id, idempotencyKey: key });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal((again.body as { id: string; method: string }).id, id);
  assert.equal((again.body as { method: string }).method, 'TRANSFER');
});

// ------------------------------------------------------------------ the method, from the verify answer only

test('the method comes from Monnify\'s verify answer: CARD -> CARD, ACCOUNT_TRANSFER -> TRANSFER; ticket PAID', async () => {
  for (const [word, method] of [['CARD', 'CARD'], ['ACCOUNT_TRANSFER', 'TRANSFER']]) {
    const { ticket, payment } = await payOnline();
    answer(payment, { paymentMethod: word });
    await settlement.verifyAndApply(payment.reference);
    const after = await rows(payment.id, ticket.id);
    assert.equal(after.payment.status, 'SUCCESS', word);
    assert.equal(after.payment.method, method, word);
    assert.equal(after.ticket.paymentStatus, 'PAID', word);
    assert.equal(after.payment.attentionReason, null, word);
  }
});

test('condition 2: a method we did not offer, or an unreadable one, goes to the attention list with the decided text; never PAID', async () => {
  for (const paymentMethod of ['USSD', 'PHONE_NUMBER', 'CASH', 'card', undefined, 42]) {
    const { ticket, payment } = await payOnline();
    answer(payment, { paymentMethod });
    await settlement.verifyAndApply(payment.reference);
    const after = await rows(payment.id, ticket.id);
    assert.equal(after.payment.status, 'PENDING', String(paymentMethod));
    assert.equal(after.payment.method, 'ONLINE', String(paymentMethod));
    assert.equal(after.ticket.paymentStatus, 'UNPAID', String(paymentMethod));
    assert.equal(after.payment.attentionReason, 'UNEXPECTED_METHOD', String(paymentMethod));
    await clearPending(t, t.users.booth.id);
  }
  const list = await admin('GET', '/admin/payments/attention');
  assert.equal(list.status, 200);
  const item = (list.body as Array<{ reason: string; text: string; countedAsRevenue: boolean }>).find((x) => x.reason === 'UNEXPECTED_METHOD');
  assert.ok(item);
  assert.equal(item.text, 'Monnify reports money received by a method we did not offer; confirm with Monnify, then settle or refund by hand.');
  assert.equal(item.countedAsRevenue, false);
});

// ------------------------------------------------------------------ condition 3

test('condition 3: a transfer after a cancel settles late (LATE_SUCCESS), recorded as TRANSFER, ticket PAID', async () => {
  const { ticket, payment } = await payOnline();
  await endIt(payment.id, 2);
  answer(payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
  await jobs.verifyOne(payment.reference);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.status, 'SUCCESS');
  assert.equal(after.payment.method, 'TRANSFER');
  assert.equal(after.ticket.paymentStatus, 'PAID');
  assert.ok(t.logs.some((l) => l.includes('LATE_SUCCESS') && l.includes(payment.reference)));
});

test('condition 3: a transfer after cash was taken is DUPLICATE, TRANSFER, the ticket keeps its cash, the log names Monnify', async () => {
  const { ticket, payment } = await payOnline();
  await endIt(payment.id);
  const cash = await as(t, t.users.booth.id, 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() });
  assert.equal(cash.status, 201, JSON.stringify(cash.body));
  answer(payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
  await jobs.verifyOne(payment.reference);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.status, 'DUPLICATE');
  assert.equal(after.payment.method, 'TRANSFER');
  assert.notEqual(after.ticket.paidPaymentId, payment.id);
  const line = t.logs.find((l) => l.includes('DOUBLE_PAYMENT') && l.includes(payment.reference));
  assert.ok(line && line.includes('Monnify confirmed') && line.includes('the Monnify dashboard'), String(line));
});

test('condition 3: a transfer at minute 35, after a 15-minute window, is still settled; past 45 minutes it is never asked', async () => {
  const late = await payOnline();
  // Started 35 minutes ago, cancelled 32 minutes ago: past LATE_CHECK_MINUTES (30)
  // after it ended, so only the 45-minute Monnify rule still asks.
  await agePayment(t, late.payment.id, 35);
  await endIt(late.payment.id, 32);
  answer(late.payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
  await jobs.sweep();
  assert.equal((await rows(late.payment.id, late.ticket.id)).payment.status, 'SUCCESS');

  const tooLate = await payOnline();
  // 46, not the constant + 1: the decided rule is 45 minutes (CLAUDE.md), so moving the constant must fail here.
  assert.equal(MONNIFY_LATE_UNTIL_MINUTES, 45);
  await agePayment(t, tooLate.payment.id, 46);
  await endIt(tooLate.payment.id, 40);
  answer(tooLate.payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
  const asked = t.monnify.verifyCalls.length;
  await jobs.sweep();
  assert.ok(!t.monnify.verifyCalls.slice(asked).includes(tooLate.payment.reference), 'asked past 45 minutes');
  assert.equal((await rows(tooLate.payment.id, tooLate.ticket.id)).payment.status, 'ABANDONED');
});

// ------------------------------------------------------------------ condition 4 and windows

test('condition 4: under PAYMENT_PROVIDER=paystack an open Monnify payment is confirmed only through Monnify; Paystack never settles it', async () => {
  const { ticket, payment } = await payOnline();
  process.env.PAYMENT_PROVIDER = 'paystack';
  // A Paystack-signed "success" for that reference changes nothing.
  assert.equal((await postWebhook(t.url, { event: 'charge.success', data: successData(payment) })).status, 200);
  assert.equal((await rows(payment.id, ticket.id)).payment.status, 'PENDING');
  // Paystack's verify is never asked; Monnify's is, and it decides.
  const paystackAsked = t.paystack.verifyCalls.length;
  answer(payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
  await settlement.verifyAndApply(payment.reference);
  assert.equal(t.paystack.verifyCalls.length, paystackAsked);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.status, 'SUCCESS');
  assert.equal(after.payment.method, 'TRANSFER');
});

test('windows: a Monnify payment waits the transfer window (15), a Paystack one the payment window (5)', async () => {
  const monnify = await payOnline();
  await agePayment(t, monnify.payment.id, 10);
  await settlement.verifyAndApply(monnify.payment.reference);
  assert.equal((await rows(monnify.payment.id, monnify.ticket.id)).payment.status, 'PENDING', 'Monnify at 10 of 15 minutes');
  await agePayment(t, monnify.payment.id, 6);
  await settlement.verifyAndApply(monnify.payment.reference);
  assert.equal((await rows(monnify.payment.id, monnify.ticket.id)).payment.status, 'ABANDONED', 'Monnify past 15 minutes');

  process.env.PAYMENT_PROVIDER = 'paystack';
  const paystack = await payOnline();
  t.paystack.verifyAnswers.set(paystack.payment.reference, { kind: 'pending', data: null, message: 'ongoing' });
  await agePayment(t, paystack.payment.id, 10);
  await settlement.verifyAndApply(paystack.payment.reference);
  assert.equal((await rows(paystack.payment.id, paystack.ticket.id)).payment.status, 'ABANDONED', 'Paystack past 5 minutes');
});

test('cancel: an ONLINE payment can be cancelled after 60 s; Monnify is asked first', async () => {
  const { ticket, payment } = await payOnline();
  await agePayment(t, payment.id, 2);
  const asked = t.monnify.verifyCalls.length;
  const res = await as(t, t.users.booth.id, 'POST', `/payments/${payment.id}/cancel`, {});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((res.body as { outcome: string }).outcome, 'CANCELLED');
  assert.ok(t.monnify.verifyCalls.slice(asked).includes(payment.reference));
  assert.equal((await rows(payment.id, ticket.id)).payment.status, 'ABANDONED');
});

// ------------------------------------------------------------------ attention (condition 1 of STEP 1, and the four conditions of STEP 2)

test('part and over payments go to the attention list, never PAID; Finance never counts them (condition 3 of STEP 2)', async () => {
  const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10); // Lagos is UTC+1
  const finance = async () => (await admin('GET', `/admin/reports/finance?from=${today}&to=${today}`)).body as { total: { total: { kobo: number; count: number }; transfer: { kobo: number } } };
  const before = await finance();
  for (const [status, paid, reason] of [['PARTIALLY_PAID', -100, 'PART_PAYMENT'], ['OVERPAID', 100, 'OVER_PAYMENT']] as const) {
    const { ticket, payment } = await payOnline();
    answer(payment, { paymentStatus: status, amountPaid: ((payment.amountKobo + paid) / 100).toFixed(2), paymentMethod: 'ACCOUNT_TRANSFER' });
    await settlement.verifyAndApply(payment.reference);
    let after = await rows(payment.id, ticket.id);
    assert.equal(after.payment.attentionReason, reason);
    assert.equal(after.payment.attentionAmountPaidKobo, payment.amountKobo + paid);
    assert.equal(after.payment.status, 'PENDING');
    // Monnify later answers a clean PAID: still never settled while it needs attention.
    answer(payment, { paymentMethod: 'ACCOUNT_TRANSFER' });
    await settlement.verifyAndApply(payment.reference);
    after = await rows(payment.id, ticket.id);
    assert.equal(after.payment.status, 'PENDING', reason);
    assert.equal(after.ticket.paymentStatus, 'UNPAID', reason);
    await clearPending(t, t.users.booth.id);
  }
  const afterFinance = await finance();
  assert.deepEqual(afterFinance.total, before.total, 'Finance changed');
});

test('condition 2 of STEP 2: "handled off-system" on a finished payment writes only the mark, audited; once only', async () => {
  const { ticket, payment } = await payOnline();
  answer(payment, { paymentStatus: 'PARTIALLY_PAID', amountPaid: '1.00', paymentMethod: 'ACCOUNT_TRANSFER' });
  await settlement.verifyAndApply(payment.reference);
  await endIt(payment.id);
  const before = await rows(payment.id, ticket.id);

  const res = await admin('POST', `/admin/payments/${payment.id}/attention-handled`, { note: 'Refunded in the Monnify dashboard' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = await rows(payment.id, ticket.id);
  assert.ok(after.payment.attentionResolvedAt);
  assert.equal(after.payment.attentionResolvedById, t.users.admin.id);
  assert.equal(after.payment.status, before.payment.status);
  assert.equal(after.payment.amountKobo, before.payment.amountKobo);
  assert.equal(after.payment.method, before.payment.method);
  assert.equal(after.ticket.paymentStatus, 'UNPAID');
  const audit = await t.prisma.auditLog.findFirst({ where: { action: 'PAYMENT_ATTENTION_HANDLED', targetId: payment.id } });
  assert.ok(audit);
  assert.equal(audit.actorId, t.users.admin.id);
  // PASS-1 (TRANSFER-1 gap): the audit VIEW shows the reference, the reason and the note.
  const view = (await admin('GET', '/admin/audit?action=PAYMENT_ATTENTION_HANDLED&pageSize=200')).body as {
    rows: Array<{ detail: Array<{ field: string; value?: unknown }> }>;
  };
  const shown = view.rows.map((r) => r.detail).find((d) => d.some((f) => f.field === 'reference' && f.value === payment.reference));
  assert.deepEqual(shown, [
    { field: 'reference', value: payment.reference },
    { field: 'reason', value: 'PART_PAYMENT' },
    { field: 'note', value: 'Refunded in the Monnify dashboard' },
  ]);

  assert.equal((await admin('POST', `/admin/payments/${payment.id}/attention-handled`, {})).status, 409);
  const open = (await admin('GET', '/admin/payments/attention')).body as Array<{ id: string }>;
  assert.ok(!open.some((x) => x.id === payment.id), 'a handled payment left the open list');
  const handled = (await admin('GET', '/admin/payments/attention?state=handled')).body as Array<{ id: string; handled: { note: string } }>;
  assert.equal(handled.find((x) => x.id === payment.id)?.handled.note, 'Refunded in the Monnify dashboard');

  // A payment that needs no attention, or a malformed id: 404.
  const clean = await payOnline();
  assert.equal((await admin('POST', `/admin/payments/${clean.payment.id}/attention-handled`, {})).status, 404);
  assert.equal((await admin('POST', '/admin/payments/not-a-uuid/attention-handled', {})).status, 404);
});

test('the attention list shows no token, checkout link or Monnify answer', async () => {
  const { ticket, payment } = await payOnline();
  answer(payment, { paymentStatus: 'OVERPAID', amountPaid: '9999.00', paymentMethod: 'ACCOUNT_TRANSFER' });
  await settlement.verifyAndApply(payment.reference);
  const text = JSON.stringify((await admin('GET', '/admin/payments/attention')).body);
  const full = await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
  assert.ok(!text.includes(full.token), 'token');
  assert.ok(!text.includes('sandbox.sdk.monnify.com'), 'checkout link');
  assert.ok(!text.includes('maskedPan') && !text.includes('MNFY|'), 'Monnify answer');
});

test('settings: the transfer window is 5-40, editable and audited', async () => {
  for (const bad of [4, 41, 1.5, '15']) {
    assert.equal((await admin('PATCH', '/admin/settings', { transferWindowMinutes: bad })).status, 400, String(bad));
  }
  const ok = await admin('PATCH', '/admin/settings', { transferWindowMinutes: 20 });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((ok.body as { transferWindowMinutes: number }).transferWindowMinutes, 20);
  const audit = await t.prisma.auditLog.findFirst({ where: { action: 'SETTINGS_CHANGED' }, orderBy: { occurredAt: 'desc' } });
  assert.ok(JSON.stringify(audit?.detail).includes('transferWindowMinutes'));
  // PASS-1 (TRANSFER-1 gap): the audit VIEW shows the change as from/to.
  const view = (await admin('GET', '/admin/audit?action=SETTINGS_CHANGED&pageSize=1')).body as {
    rows: Array<{ detail: Array<{ field: string; from?: unknown; to?: unknown }> }>;
  };
  assert.deepEqual(view.rows[0].detail.find((f) => f.field === 'transferWindowMinutes'), { field: 'transferWindowMinutes', from: 15, to: 20 });
});
