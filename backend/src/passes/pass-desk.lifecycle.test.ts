import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { bootTestApp, call, type TestApp } from '../test-support/app';
import { CHECKOUT_PREFIX, postWebhook } from '../test-support/paystack';
import { monnifyAnswer } from '../test-support/monnify';
import { FAKE_PAY_URL } from '../test-support/mail';
import { as, ensureCategory, newKey } from '../test-support/tickets';
import { makeTicket } from '../test-support/tickets';
import { startCard, clearPending } from '../test-support/payments';
import { PASS_VERIFY_MARK, SettlementService } from '../payments/settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { PassLinksService } from './pass-links.service';
import { RedisService } from '../redis.service';
import type { GatewayVerifyResult } from '../gateways/payment-gateway';
import { assertMailConfig } from '../mail/mail.service';

/**
 * PASS-2c: pay at the desk, and pass payments through the server's gateway
 * (Paystack here), through the real app over HTTP (Paystack and Monnify
 * faked, no network, MAIL_DELIVERY off: no fake mail is installed, so no
 * email can go anywhere). Each test names the rule it proves (D1..D17, L1);
 * the fail-when-removed runs are in .evidence/PASS-2c.txt.
 */

let t: TestApp;
let settlement: SettlementService;
let jobs: ReconciliationService;
let vehicleCategoryId: string;
let regularId: string;
const saved = { provider: process.env.PAYMENT_PROVIDER, payUrl: process.env.PASS_PAY_URL };

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  settlement = t.app.get(SettlementService);
  jobs = t.app.get(ReconciliationService);
  vehicleCategoryId = (await ensureCategory(t)).id;
  const res = await admin('POST', '/admin/customer-categories', { code: 'DESK', name: 'Desk user', allowedMonths: [1, 3], receiptRequired: false });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  regularId = res.body.id;
});
after(async () => {
  await t?.close();
  for (const [name, value] of [['PAYMENT_PROVIDER', saved.provider], ['PASS_PAY_URL', saved.payUrl]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  process.env.PAYMENT_PROVIDER = 'paystack';
  process.env.PASS_PAY_URL = FAKE_PAY_URL;
  t.paystack.configured = true;
  t.paystack.verifyAnswers.clear();
  t.monnify.configured = true;
  t.monnify.verifyAnswers.clear();
});

const admin = (method: string, path: string, body?: unknown, device?: string) =>
  as(t, t.users.admin.id, method, path, body, device ? { device } : {});

let plateSeq = 0;
const plate = () => `DK${randomBytes(2).toString('hex').toUpperCase()} ${++plateSeq}`;

async function newPass(o: { amountKobo?: number } = {}) {
  const res = await admin('POST', '/admin/passes', {
    holderName: 'Ada Obi',
    phone: '+234 801 234 5678',
    email: 'ada@example.com',
    plate: plate(),
    vehicleCategoryId,
    customerCategoryId: regularId,
    months: 1,
    amountKobo: o.amountKobo ?? 1_500_000,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { passId: res.body.id as string, periodId: res.body.awaitingPayment.periodId as string, plate: res.body.plate as string };
}

const payNow = (p: { passId: string; periodId: string }, key = newKey(), device?: string) =>
  admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/pay-now`, { idempotencyKey: key }, device);
const stop = (p: { passId: string; periodId: string }, note?: string) =>
  admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/checkout/stop`, note ? { note } : {});
const checkNow = (p: { passId: string; periodId: string }) => admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/check-payment`);
const cash = (p: { passId: string; periodId: string }) => admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/cash`, { idempotencyKey: newKey() });

const periodOf = (periodId: string) => t.prisma.passPeriod.findUniqueOrThrow({ where: { id: periodId } });
const paymentsOf = (periodId: string) => t.prisma.payment.findMany({ where: { passPeriodId: periodId }, orderBy: { createdAt: 'asc' } });
const linksOf = (periodId: string) => t.prisma.passPayLink.findMany({ where: { passPeriodId: periodId }, orderBy: { createdAt: 'asc' } });
const audits = (action: string, targetId?: string) =>
  t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: action as never, ...(targetId ? { targetId } : {}) }, orderBy: { occurredAt: 'asc' } });

/** A pass with a desk checkout open: the PENDING payment and what the answer carried. */
async function opened(o: Parameters<typeof newPass>[0] = {}) {
  const p = await newPass(o);
  const res = await payNow(p);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.state, 'CHECKOUT', JSON.stringify(res.body));
  const [payment] = await paymentsOf(p.periodId);
  return { ...p, payment, token: res.body.token as string, body: res.body };
}

/** Paystack's verify answer, as the gateway maps it (success / failed / abandoned / pending). */
function paystackAnswer(payment: { reference: string; amountKobo: number }, over: Record<string, unknown> = {}): GatewayVerifyResult {
  const data: Record<string, unknown> = {
    reference: payment.reference,
    status: 'success',
    amount: payment.amountKobo,
    currency: 'NGN',
    channel: 'card',
    paid_at: '2026-12-14T10:00:00.000Z',
    authorization: { last4: '4081', authorization_code: 'AUTH_secret123' },
    customer: { email: 'walkin@gsds.com.ng' },
    ...over,
  };
  const kind = data.status === 'success' ? 'success' : data.status === 'failed' ? 'failed' : data.status === 'abandoned' ? 'abandoned' : 'pending';
  return { kind, data, message: String(data.status) };
}

async function agePayment(paymentId: string, minutes: number) {
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - ($1 || ' minutes')::interval WHERE id = $2::uuid`, String(minutes), paymentId);
}

// ------------------------------------------------------------------ pay now

test('D1 pay now: ONE link shown at the desk (via DESK, only its hash stored), ONE Paystack checkout for the period amount (card + bank_transfer, the anonymous address), audited with admin, device and time; a live emailed link is replaced', async () => {
  const p = await newPass();
  // An emailed link already live for the period (written as the email route writes it; mail is off in this file).
  const [emailed] = await t.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO pass_pay_link (id, site_id, pass_period_id, token_hash, created_by) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4::uuid) RETURNING id::text AS id`,
    t.siteId, p.periodId, createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'), t.users.admin.id,
  );
  const res = await payNow(p, newKey(), 'portal-device-7');
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.state, 'CHECKOUT');
  assert.match(res.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(res.body.payUrl, FAKE_PAY_URL);
  assert.equal(res.body.provider, 'PAYSTACK');
  assert.equal(res.body.amountKobo, 1_500_000);

  const links = await linksOf(p.periodId);
  assert.equal(links.length, 2);
  const old = links.find((l) => l.id === emailed.id)!;
  const desk = links.find((l) => l.id !== emailed.id)!;
  assert.equal(old.revokedReason, 'REPLACED');
  assert.equal(desk.via, 'DESK');
  assert.equal(desk.tokenHash, createHash('sha256').update(res.body.token).digest('hex'));
  assert.equal(desk.revokedAt, null);

  const [payment] = await paymentsOf(p.periodId);
  assert.equal(payment.provider, 'PAYSTACK');
  assert.equal(payment.method, 'ONLINE');
  assert.equal(payment.status, 'PENDING');
  assert.equal(payment.amountKobo, 1_500_000);
  assert.equal(payment.passPayLinkId, desk.id);
  assert.equal(res.body.checkoutUrl, `${CHECKOUT_PREFIX}${payment.reference}`);
  const init = t.paystack.initCalls.filter((x) => x.reference === payment.reference);
  assert.equal(init.length, 1, 'one checkout');
  assert.deepEqual(init[0].channels, ['card', 'bank_transfer']);
  assert.equal(init[0].email, 'walkin@gsds.com.ng');
  assert.equal(init[0].amountKobo, 1_500_000);

  const [a] = await audits('PASS_DESK_PAY_OPENED', desk.id);
  assert.equal(a.actorId, t.users.admin.id);
  assert.ok(a.occurredAt instanceof Date);
  assert.deepEqual(
    { ...(a.detail as Record<string, unknown>), expiresAt: undefined },
    { plate: p.plate, periodSeq: 1, amountKobo: 1_500_000, provider: 'PAYSTACK', replaced: true, device: 'portal-device-7', expiresAt: undefined },
  );
});

test('D2 no email needed: with MAIL_DELIVERY off the email route refuses, pay now works, and nothing is mailed', async () => {
  const p = await newPass();
  const link = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link`);
  assert.equal(link.status, 409);
  const res = await payNow(p);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(await t.prisma.emailMessage.count({ where: { passId: p.passId } }), 0);
});

test('D3 the token is in the pay-now answer ONLY: never in a log line, an audit row, a database text column, a Redis key or value, or the pass view', async () => {
  const before = t.logs.length;
  const o = await opened();
  const view = await admin('GET', `/admin/passes/${o.passId}`);
  assert.equal(view.status, 200);
  assert.ok(!JSON.stringify(view.body).includes(o.token), 'the pass view');
  assert.ok(!t.logs.slice(before).some((l) => l.includes(o.token)), 'a log line');
  assert.ok(!t.logs.slice(before).some((l) => l.includes(o.body.checkoutUrl)), 'the checkout address in a log line');
  const tables = ['audit_log', 'pass_pay_link', 'payment', 'email_message', 'scan_event'];
  for (const table of tables) {
    const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM ${table} x WHERE x::text LIKE '%' || $1 || '%'`, o.token);
    assert.equal(Number(n), 0, `${table} holds the token`);
  }
  const redis = t.app.get(RedisService).connection();
  const keys = await redis.keys('*');
  assert.ok(!keys.some((k) => k.includes(o.token)), 'a Redis key');
  for (const k of keys.filter((x) => x.startsWith('pass-desk:'))) {
    const v = await redis.get(k);
    assert.ok(!(v ?? '').includes(o.token), 'a Redis value');
  }
});

test('D4 one key, one link: the same key again is refused (no second token); a double click at once opens ONE checkout', async () => {
  const p = await newPass();
  const key = newKey();
  const first = await payNow(p, key);
  assert.equal(first.status, 201);
  const again = await payNow(p, key);
  assert.equal(again.status, 409);
  assert.match(again.body.message, /cannot be shown again/);
  assert.equal(again.body.token, undefined);
  assert.equal((await linksOf(p.periodId)).length, 1);
  assert.equal((await paymentsOf(p.periodId)).length, 1);

  const q = await newPass();
  const both = await Promise.all([payNow(q), payNow(q)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
  assert.equal((await paymentsOf(q.periodId)).length, 1);
  assert.equal((await linksOf(q.periodId)).filter((l) => l.revokedAt === null).length, 1);
});

test('D5 the amount is frozen once the desk checkout is open (HTTP 409 and the database)', async () => {
  const o = await opened();
  const res = await admin('PATCH', `/admin/passes/${o.passId}/periods/${o.periodId}`, { amountKobo: 1_600_000 });
  assert.equal(res.status, 409);
  await assert.rejects(t.prisma.$executeRawUnsafe(`UPDATE pass_period SET amount_kobo = 1600000 WHERE id = $1::uuid`, o.periodId), /frozen/);
});

// -------------------------------------------------------- verify only, Paystack

test('D6 a Paystack webhook never settles (or fails) a pass payment: it only asks for a verify; the verify answer decides', async () => {
  const o = await opened();
  t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, { status: 'ongoing' }));
  const calls = t.paystack.verifyCalls.length;
  const hook = await postWebhook(t.url, { event: 'charge.success', data: paystackAnswer(o.payment).data });
  assert.equal(hook.status, 200);
  assert.equal(t.paystack.verifyCalls.length, calls + 1, 'one verify asked');
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } })).status, 'PENDING', 'the body settled nothing');
  const failed = await postWebhook(t.url, { event: 'charge.failed', data: { ...paystackAnswer(o.payment).data, status: 'failed' } });
  assert.equal(failed.status, 200);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } })).status, 'PENDING', 'a failed body changes nothing');
  assert.equal(await settlement.settleSuccess(o.payment.reference, paystackAnswer(o.payment).data!, 'webhook', 'PAYSTACK'), 'wrong-source');
  assert.equal((await periodOf(o.periodId)).status, 'UNPAID');
  // The verify answer settles it.
  t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment));
  await settlement.verifyAndApply(o.payment.reference);
  assert.equal((await periodOf(o.periodId)).status, 'PAID');
});

test('D7 Paystack PAID only on the pass rule: wrong amount, currency, fee passed to the customer (requested_amount), or a channel we did not offer -> never PAID, the attention list', async () => {
  const cases: Array<[string, (pm: { amountKobo: number }) => Record<string, unknown>, string]> = [
    ['part', (pm) => ({ amount: pm.amountKobo - 100 }), 'PART_PAYMENT'],
    ['over', (pm) => ({ amount: pm.amountKobo + 100 }), 'OVER_PAYMENT'],
    ['currency', () => ({ currency: 'USD' }), 'AMOUNT_MISMATCH'],
    ['fee passed on', (pm) => ({ amount: pm.amountKobo + 23_000, requested_amount: pm.amountKobo }), 'OVER_PAYMENT'],
    ['requested differs', (pm) => ({ requested_amount: pm.amountKobo - 1 }), 'AMOUNT_MISMATCH'],
    ['ussd', () => ({ channel: 'ussd' }), 'UNEXPECTED_METHOD'],
    ['pay with bank', () => ({ channel: 'bank' }), 'UNEXPECTED_METHOD'],
  ];
  const seen: string[] = [];
  for (const [name, over, reason] of cases) {
    const o = await opened();
    t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, over(o.payment)));
    await settlement.verifyAndApply(o.payment.reference);
    const row = await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } });
    seen.push(`${name}: ${row.status} ${row.attentionReason}`);
    assert.notEqual(row.status, 'SUCCESS', name);
    assert.equal(row.attentionReason, reason, name);
    assert.equal((await periodOf(o.periodId)).status, 'UNPAID', name);
  }
  console.log('D7 ' + seen.join(' | '));
});

test('D8 the method comes from Paystack\'s own channel: card -> CARD, bank_transfer -> TRANSFER; the period PAID, the QR issued, audited "Paystack verify"', async () => {
  for (const [channel, method] of [['card', 'CARD'], ['bank_transfer', 'TRANSFER']] as const) {
    const o = await opened();
    t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, { channel }));
    await settlement.verifyAndApply(o.payment.reference);
    const row = await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } });
    assert.equal(row.status, 'SUCCESS');
    assert.equal(row.method, method);
    assert.equal((row.paystackEvent as Record<string, unknown>)[PASS_VERIFY_MARK], 'verify', 'the stored answer is marked as the verify answer');
    assert.equal((await periodOf(o.periodId)).status, 'PAID');
    assert.equal(await t.prisma.passToken.count({ where: { passId: o.passId } }), 1);
    const [a] = await audits('PASS_ONLINE_PAID', o.payment.id);
    assert.equal((a.detail as Record<string, unknown>).confirmedBy, 'Paystack verify');
    assert.equal((a.detail as Record<string, unknown>).method, method);
  }
});

test('D9 each payment keeps its own gateway: a Monnify desk payment made before the switch still settles through Monnify; a Paystack answer for it is ignored', async () => {
  process.env.PAYMENT_PROVIDER = 'monnify';
  const o = await opened();
  assert.equal(o.payment.provider, 'MONNIFY');
  process.env.PAYMENT_PROVIDER = 'paystack';
  assert.equal(await settlement.settleSuccess(o.payment.reference, paystackAnswer(o.payment).data!, 'verify', 'PAYSTACK'), 'wrong-provider');
  t.monnify.verifyAnswers.set(o.payment.reference, monnifyAnswer(o.payment.reference, o.payment.amountKobo));
  const paystackCalls = t.paystack.verifyCalls.length;
  await settlement.verifyAndApply(o.payment.reference);
  assert.equal(t.paystack.verifyCalls.length, paystackCalls, 'Paystack was not asked');
  assert.equal((await periodOf(o.periodId)).status, 'PAID');
});

test('D10 the database: a Paystack pass payment confirmed without Paystack\'s stored answer is refused; a Paystack TICKET payment still cannot be ONLINE or go on the attention list', async () => {
  const o = await opened();
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE payment SET status = 'SUCCESS', method = 'CARD', paid_at = now() WHERE id = $1::uuid`, o.payment.id),
    /confirmed only with its own gateway's verify answer/,
  );
  // A webhook body stored as it came (no settlement mark) is refused too: that is what the release before
  // PASS-2c writes when a Paystack webhook arrives after a code-only rollback (rehearsed: it settled one).
  await assert.rejects(
    t.prisma.$executeRawUnsafe(
      `UPDATE payment SET status = 'SUCCESS', method = 'CARD', paid_at = now(),
         paystack_event = '{"status":"success","channel":"bank_transfer","currency":"NGN"}'::jsonb WHERE id = $1::uuid`,
      o.payment.id,
    ),
    /confirmed only with its own gateway's verify answer/,
  );
  await clearPending(t, t.users.booth.id);
  const ticket = await makeTicket(t);
  const started = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE payment SET attention_reason = 'AMOUNT_MISMATCH', attention_at = now() WHERE id = $1::uuid`, started.body.id),
    /payment_attention_check/,
  );
  await assert.rejects(
    t.prisma.$executeRawUnsafe(
      `INSERT INTO payment (id, site_id, ticket_id, amount_kobo, method, provider, status, reference, idempotency_key, operator_id, gate_id, device_ref, updated_at)
       SELECT gen_random_uuid(), site_id, ticket_id, amount_kobo, 'ONLINE', 'PAYSTACK', 'ABANDONED', 'QRP_' || md5(random()::text), md5(random()::text), operator_id, gate_id, device_ref, now()
         FROM payment WHERE id = $1::uuid`,
      started.body.id,
    ),
    /payment_method_provider_check/,
  );
  await clearPending(t, t.users.booth.id);
});

test('D11 abandon: Paystack "abandoned" never ends a pass payment before 45 minutes; after them it is ABANDONED; a success later still settles (LATE_SUCCESS); ended Paystack pass payments are re-checked for 8 hours, once in each 15 minutes', async () => {
  const o = await opened();
  t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, { status: 'abandoned' }));
  await agePayment(o.payment.id, 10);
  await settlement.verifyAndApply(o.payment.reference);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } })).status, 'PENDING', 'at 10 minutes');
  await agePayment(o.payment.id, 46);
  await settlement.verifyAndApply(o.payment.reference);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } })).status, 'ABANDONED', 'at 46 minutes');

  // Five hours later, at the start of a 15-minute block: the sweep asks Paystack; in the middle of one it does not.
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '300 minutes', updated_at = now() - interval '200 minutes' WHERE id = $1::uuid`, o.payment.id);
  let calls = t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length;
  await jobs.sweep();
  assert.equal(t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length, calls + 1, 'asked at 300 minutes');
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '307 minutes', updated_at = now() - interval '200 minutes' WHERE id = $1::uuid`, o.payment.id);
  calls = t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length;
  await jobs.sweep();
  assert.equal(t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length, calls, 'not asked at 307 minutes');
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '9 hours', updated_at = now() - interval '200 minutes' WHERE id = $1::uuid`, o.payment.id);
  calls = t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length;
  await jobs.sweep();
  assert.equal(t.paystack.verifyCalls.filter((r) => r === o.payment.reference).length, calls, 'not after 8 hours');

  // Paid late (within the 8 hours): still settles.
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '120 minutes', updated_at = now() - interval '60 minutes' WHERE id = $1::uuid`, o.payment.id);
  t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, { channel: 'bank_transfer' }));
  await settlement.verifyEnded(o.payment.reference);
  const row = await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } });
  assert.equal(row.status, 'SUCCESS');
  assert.equal(row.method, 'TRANSFER');
  assert.equal((await periodOf(o.periodId)).status, 'PAID');
  assert.ok(t.logs.some((l) => l.includes(`LATE_SUCCESS for ${o.payment.reference}`)));
});

// --------------------------------------------------------- stop this checkout

test('D12 stop: the gateway is asked first. No answer -> 409, nothing changes. Paid -> PAID, nothing stopped. Unpaid -> ABANDONED, the link revoked CHECKOUT_STOPPED, audited; cash is then taken; money arriving later is a DUPLICATE (refund in the Paystack dashboard)', async () => {
  // No answer.
  const a = await opened();
  t.paystack.verifyAnswers.set(a.payment.reference, { kind: 'unknown', data: null, message: 'timeout' });
  const none = await stop(a);
  assert.equal(none.status, 409);
  assert.match(none.body.message, /did not answer, so nothing changed/);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: a.payment.id } })).status, 'PENDING');
  assert.equal((await linksOf(a.periodId)).filter((l) => l.revokedAt === null).length, 1);

  // Paid after all.
  const b = await opened();
  t.paystack.verifyAnswers.set(b.payment.reference, paystackAnswer(b.payment));
  const paid = await stop(b);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.result, 'PAID');
  assert.equal((await periodOf(b.periodId)).status, 'PAID');
  assert.equal((await audits('PASS_DESK_PAY_STOPPED', b.payment.id)).length, 0);

  // Unpaid: stopped.
  const c = await opened();
  t.paystack.verifyAnswers.set(c.payment.reference, paystackAnswer(c.payment, { status: 'ongoing' }));
  assert.equal((await cash(c)).status, 409, 'cash is refused while the checkout is open');
  const stopped = await stop(c, 'holder will pay cash');
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal(stopped.body.result, 'STOPPED');
  assert.match(stopped.body.message, /refunded in the Paystack dashboard/);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: c.payment.id } })).status, 'ABANDONED');
  const [link] = await linksOf(c.periodId);
  assert.equal(link.revokedReason, 'CHECKOUT_STOPPED');
  assert.equal(link.revokedById, t.users.admin.id);
  const [audit] = await audits('PASS_DESK_PAY_STOPPED', c.payment.id);
  assert.equal(audit.actorId, t.users.admin.id);
  assert.deepEqual(
    { ...(audit.detail as Record<string, unknown>) },
    { plate: c.plate, periodSeq: 1, reference: c.payment.reference, provider: 'PAYSTACK', gatewayAnswer: 'pending', device: 'test-device-1', note: 'holder will pay cash' },
  );
  const took = await cash(c);
  assert.equal(took.status, 201, JSON.stringify(took.body));
  assert.equal((await periodOf(c.periodId)).status, 'PAID');
  // The holder's transfer lands after all.
  t.paystack.verifyAnswers.set(c.payment.reference, paystackAnswer(c.payment, { channel: 'bank_transfer' }));
  await settlement.verifyEnded(c.payment.reference);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: c.payment.id } })).status, 'DUPLICATE');
  assert.ok(t.logs.some((l) => l.includes(`DOUBLE_PAYMENT for ${c.payment.reference}`) && l.includes('refund it in the Paystack dashboard')));
});

test('D13 after a stop, pay now again opens a new checkout at once; without a stop, a checkout that ended less than 45 minutes ago blocks it (with the time it may be tried again)', async () => {
  const s = await opened();
  t.paystack.verifyAnswers.set(s.payment.reference, paystackAnswer(s.payment, { status: 'abandoned' }));
  assert.equal((await stop(s)).status, 200);
  const again = await payNow(s);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal((await paymentsOf(s.periodId)).length, 2);

  const n = await opened();
  t.paystack.verifyAnswers.set(n.payment.reference, paystackAnswer(n.payment, { status: 'abandoned' }));
  await agePayment(n.payment.id, 46);
  await settlement.verifyAndApply(n.payment.reference);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: n.payment.id } })).status, 'ABANDONED');
  await agePayment(n.payment.id, 20); // ended, but created only 20 minutes ago
  const blocked = await payNow(n);
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.message, /less than 45 minutes ago .* Try again after \d\d:\d\d, or take cash/);
});

// ------------------------------------------------------- check payment now

test('D14 check payment now: one verify, audited; it changes nothing itself; a second click within 10 seconds asks nothing', async () => {
  const o = await opened();
  t.paystack.verifyAnswers.set(o.payment.reference, paystackAnswer(o.payment, { status: 'ongoing' }));
  const calls = t.paystack.verifyCalls.length;
  const first = await checkNow(o);
  assert.equal(first.status, 200);
  assert.equal(first.body.queued, true);
  assert.equal(t.paystack.verifyCalls.length, calls + 1);
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: o.payment.id } })).status, 'PENDING');
  const second = await checkNow(o);
  assert.equal(second.body.queued, false);
  assert.equal(t.paystack.verifyCalls.length, calls + 1);
  const [a] = await audits('PASS_PAYMENT_CHECK_ASKED', o.payment.id);
  assert.equal(a.actorId, t.users.admin.id);
  assert.equal((a.detail as Record<string, unknown>).reference, o.payment.reference);
  const none = await checkNow(await newPass());
  assert.equal(none.status, 409);
});

// -------------------------------------------------------------- availability

test('D15 pay now is offered only when it can work, with the reason: the gateway has no keys, PASS_PAY_URL is not set, or the amount is under the gateway minimum (Paystack ₦50, Monnify ₦20)', async () => {
  const p = await newPass();
  const view = async () => (await admin('GET', `/admin/passes/${p.passId}`)).body.deskPay;
  assert.deepEqual(await view(), { available: true, provider: 'PAYSTACK', reason: null });

  t.paystack.configured = false;
  const keys = await view();
  assert.equal(keys.available, false);
  assert.match(keys.reason, /not set up on this server \(the Paystack keys are missing\)/);
  const refused = await payNow(p);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.message, keys.reason);
  assert.equal((await linksOf(p.periodId)).length, 0);
  t.paystack.configured = true;

  delete process.env.PASS_PAY_URL;
  assert.match((await view()).reason, /PASS_PAY_URL/);
  assert.equal((await payNow(p)).status, 409);
  process.env.PASS_PAY_URL = FAKE_PAY_URL;

  const small = await newPass({ amountKobo: 3_000 });
  const smallView = (await admin('GET', `/admin/passes/${small.passId}`)).body.deskPay;
  assert.match(smallView.reason, /Paystack takes at least ₦50/);
  assert.equal((await payNow(small)).status, 409);
  process.env.PAYMENT_PROVIDER = 'monnify';
  assert.equal((await admin('GET', `/admin/passes/${small.passId}`)).body.deskPay.available, true);
  assert.equal((await payNow(small)).status, 201);
});

test('D16 the gateway refuses to start: no token is handed out, the desk link is stopped at once, audited; the amount stays frozen (a payment row exists, Q2); pay now works again at once', async () => {
  const p = await newPass();
  t.paystack.onInitialize = () => ({ outcome: 'refused', authorizationUrl: null, accessCode: null, message: 'no' });
  try {
    const res = await payNow(p);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.state, 'UNAVAILABLE');
    assert.equal(res.body.token, undefined);
    const [link] = await linksOf(p.periodId);
    assert.equal(link.revokedReason, 'CHECKOUT_STOPPED');
    const [a] = await audits('PASS_LINK_REVOKED', link.id);
    assert.equal((a.detail as Record<string, unknown>).reason, 'CHECKOUT_NOT_STARTED');
    assert.equal((await admin('PATCH', `/admin/passes/${p.passId}/periods/${p.periodId}`, { amountKobo: 1_400_000 })).status, 409);
  } finally {
    const { acceptedInit } = await import('../test-support/paystack');
    t.paystack.onInitialize = acceptedInit;
  }
  const again = await payNow(p);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.state, 'CHECKOUT');
});

test('D17 after a reload the pass page knows a checkout is open at the desk (gateway, since when) but never its token; the QR cannot be drawn again', async () => {
  const o = await opened();
  const view = (await admin('GET', `/admin/passes/${o.passId}`)).body;
  assert.equal(view.awaitingPayment.online.via, 'DESK');
  assert.equal(view.awaitingPayment.online.provider, 'PAYSTACK');
  assert.equal(view.awaitingPayment.paymentPending, true);
  assert.equal(view.payLink.via, 'DESK');
  assert.ok(!JSON.stringify(view).includes(o.token));
  assert.ok(!JSON.stringify(view).includes(o.payment.reference), 'not even the reference');
});

// ---------------------------------------------------------------- the list

test('D19 (TERM-1, O3) while the card terminal is live, test-mode Pay online is refused for passes: pay now, a new link, and the pay page of a link already out', async () => {
  const open = await opened();
  const fresh = await newPass();
  const inits = t.paystack.initCalls.length;
  const links = t.app.get(PassLinksService) as unknown as { mail: { canSend: () => boolean } };
  const canSend = links.mail.canSend;
  process.env.PAYSTACK_TERMINAL_MODE = 'live';
  links.mail.canSend = () => true;
  try {
    const now = await payNow(fresh);
    assert.equal(now.status, 409);
    assert.match(now.body.message, /test mode/);
    const desk = (await admin('GET', `/admin/passes/${fresh.passId}`)).body.deskPay;
    assert.equal(desk.available, false);
    assert.match(desk.reason, /test mode/);
    const sent = await admin('POST', `/admin/passes/${fresh.passId}/periods/${fresh.periodId}/link`);
    assert.equal(sent.status, 409);
    assert.match(sent.body.message, /test mode/);
    assert.deepEqual(await linksOf(fresh.periodId), []);
    const page = await call(t, 'POST', '/pass-pay/checkout', { body: { token: open.token } });
    assert.deepEqual([page.body.state, page.body.checkoutUrl], ['UNAVAILABLE', undefined]);
    assert.equal(t.paystack.initCalls.length, inits);
  } finally {
    delete process.env.PAYSTACK_TERMINAL_MODE;
    links.mail.canSend = canSend;
  }
  // Control: the terminal in test mode again, and the same link opens its checkout.
  assert.equal((await call(t, 'POST', '/pass-pay/checkout', { body: { token: open.token } })).body.state, 'CHECKOUT');
});

test('L1 the pass list hides cancelled passes by default; "cancelled" shows only them; "everything" shows both; passes are never deleted', async () => {
  const keep = await newPass();
  const gone = await newPass();
  const c = await admin('POST', `/admin/passes/${gone.passId}/cancel`, { reason: 'test pass' });
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const ids = async (state?: string) =>
    ((await admin('GET', `/admin/passes${state ? `?state=${state}` : ''}`)).body as Array<{ id: string }>).map((x) => x.id);
  const all = await ids();
  assert.ok(all.includes(keep.passId));
  assert.ok(!all.includes(gone.passId));
  const cancelled = await ids('cancelled');
  assert.ok(cancelled.includes(gone.passId));
  assert.ok(!cancelled.includes(keep.passId));
  const everything = await ids('everything');
  assert.ok(everything.includes(gone.passId) && everything.includes(keep.passId));
  await assert.rejects(t.prisma.$executeRawUnsafe(`DELETE FROM pass WHERE id = $1::uuid`, gone.passId));
});

test('D18 the desk QR points only at our own pay page: PASS_PAY_URL must be https://<API_HOST>/pay even while email is off (start-up)', () => {
  const off = { MAIL_DELIVERY: 'off', API_HOST: 'qrpark-api.gsds.com.ng' } as NodeJS.ProcessEnv;
  assert.doesNotThrow(() => assertMailConfig({ ...off, PASS_PAY_URL: 'https://qrpark-api.gsds.com.ng/pay' }));
  assert.doesNotThrow(() => assertMailConfig({ ...off }));
  assert.throws(() => assertMailConfig({ ...off, PASS_PAY_URL: 'https://evil.example/pay' }), /on our own API host/);
  assert.throws(() => assertMailConfig({ ...off, PASS_PAY_URL: 'http://qrpark-api.gsds.com.ng/pay' }), /https/);
});
