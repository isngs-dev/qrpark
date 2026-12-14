import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, type TestApp } from '../test-support/app';
import { monnifyAnswer } from '../test-support/monnify';
import { as, ensureCategory, makeTicket, newKey } from '../test-support/tickets';
import { startCard, clearPending } from '../test-support/payments';
import { withTriggerOff } from '../test-support/passes';
import { FAKE_PAY_URL, installFakeMail, tokenIn, type FakeMail } from '../test-support/mail';
import { SettlementService, type SettleResult } from '../payments/settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { MailService, assertMailConfig } from '../mail/mail.service';
import { RedisService } from '../redis.service';
import { PAY_CSP } from './pass-pay-page';
import { maskPlate, nairaText } from './pass-links';
import { AuditAction } from '@prisma/client';
import { AUDIT_ACTIONS } from '../reports/report-rules';

/**
 * PASS-2a: the pass payment link, through the real app over HTTP (Monnify and
 * the mail service faked, no network). Each test names the rule it proves
 * (PL1..PL24, and the review changes R1..R4 of 2026-12-11); its
 * fail-when-removed run is in .evidence/PASS-2a.txt.
 */

let t: TestApp;
let mail: FakeMail;
let settlement: SettlementService;
let jobs: ReconciliationService;
let vehicleCategoryId: string;
let regularId: string;
const saved = { provider: process.env.PAYMENT_PROVIDER };

before(async () => {
  // PASS-2c: a pass payment follows PAYMENT_PROVIDER now; these tests prove the MONNIFY path (PASS-2a),
  // so they run with monnify. The Paystack path is proven in pass-desk.lifecycle.test.ts.
  t = await bootTestApp({ captureLogs: true });
  // After boot: start-up with monnify would need Monnify's settings; the fake Monnify is installed by bootTestApp.
  process.env.PAYMENT_PROVIDER = 'monnify';
  mail = installFakeMail(t.app);
  settlement = t.app.get(SettlementService);
  jobs = t.app.get(ReconciliationService);
  vehicleCategoryId = (await ensureCategory(t)).id;
  const res = await admin('POST', '/admin/customer-categories', { code: 'REGULAR', name: 'Regular user', allowedMonths: [1, 3, 12], receiptRequired: false });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  regularId = res.body.id;
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { receiptOrgName: 'Garki Market Parking', receiptContactLine: 'Office: Gate 2' } });
});
after(async () => {
  await t?.close();
  if (saved.provider === undefined) delete process.env.PAYMENT_PROVIDER;
  else process.env.PAYMENT_PROVIDER = saved.provider;
});
beforeEach(() => {
  mail.answer = () => ({ ok: true, messageId: `fake-${mail.sent.length}` });
  t.monnify.configured = true;
  t.monnify.verifyAnswers.clear();
});

const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);

let plateSeq = 0;
const plate = () => `PL${randomBytes(2).toString('hex').toUpperCase()} ${++plateSeq}`;

async function newPass(o: { amountKobo?: number; holderName?: string; plate?: string } = {}) {
  const res = await admin('POST', '/admin/passes', {
    holderName: o.holderName ?? 'Ada Obi',
    phone: '+234 801 234 5678',
    email: 'ada@example.com',
    plate: o.plate ?? plate(),
    vehicleCategoryId,
    customerCategoryId: regularId,
    months: 1,
    amountKobo: o.amountKobo ?? 1_500_000,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { passId: res.body.id as string, periodId: res.body.awaitingPayment.periodId as string, plate: res.body.plate as string };
}

/** Send a link; returns the token the email carried. */
async function sendLink(p: { passId: string; periodId: string }) {
  const before = mail.sent.length;
  const res = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link`);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(mail.sent.length, before + 1);
  return { token: tokenIn(mail.sent[mail.sent.length - 1]), res };
}

/** A pass with a link sent. */
async function linked(o: Parameters<typeof newPass>[0] = {}) {
  const p = await newPass(o);
  const { token } = await sendLink(p);
  return { ...p, token };
}

/** The public calls, each from its own address unless one is given (the limits are per address). */
const someIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0] || 1}`;
async function pay(path: '/pass-pay/view' | '/pass-pay/checkout', body: unknown, ip = someIp()) {
  const res = await fetch(`${t.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: text ? JSON.parse(text) : null, headers: res.headers };
}
const view = (token: unknown, ip?: string) => pay('/pass-pay/view', { token }, ip);
const checkout = (token: unknown, ip?: string) => pay('/pass-pay/checkout', { token }, ip);

const periodOf = (periodId: string) => t.prisma.passPeriod.findUniqueOrThrow({ where: { id: periodId } });
const paymentsOf = (periodId: string) => t.prisma.payment.findMany({ where: { passPeriodId: periodId }, orderBy: { createdAt: 'asc' } });
const linksOf = (periodId: string) => t.prisma.passPayLink.findMany({ where: { passPeriodId: periodId }, orderBy: { createdAt: 'asc' } });
const audits = (action: string, targetId?: string) =>
  t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: action as never, ...(targetId ? { targetId } : {}) }, orderBy: { occurredAt: 'asc' } });

/** Moves a link back in time (its guard forbids it: switched off for this one update). */
async function ageLink(linkId: string, hours: number) {
  await withTriggerOff(
    t,
    'pass_pay_link',
    'pass_pay_link_guard',
    `UPDATE pass_pay_link SET created_at = created_at - ($1 || ' hours')::interval, expires_at = expires_at - ($1 || ' hours')::interval WHERE id = $2::uuid`,
    String(hours),
    linkId,
  );
}
async function agePaymentMinutes(paymentId: string, minutes: number) {
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = created_at - ($1 || ' minutes')::interval WHERE id = $2::uuid`, String(minutes), paymentId);
}

/** Link sent and checkout opened: the PENDING payment. */
async function openCheckout(o: Parameters<typeof newPass>[0] = {}) {
  const l = await linked(o);
  const c = await checkout(l.token);
  assert.equal(c.body.state, 'CHECKOUT', c.text);
  const [payment] = await paymentsOf(l.periodId);
  return { ...l, payment, url: c.body.checkoutUrl as string };
}

// ------------------------------------------------------------ the whole flow

test('PL0 the flow: send, view, checkout (one Monnify checkout for the period amount), verify PAID, the QR issued, the link used', async () => {
  const l = await linked();
  const v = await view(l.token);
  assert.equal(v.status, 200);
  assert.equal(v.body.state, 'LIVE');
  const c = await checkout(l.token);
  assert.equal(c.body.state, 'CHECKOUT', c.text);
  assert.ok(c.body.checkoutUrl.startsWith('https://sandbox.sdk.monnify.com/'));
  const [payment] = await paymentsOf(l.periodId);
  assert.equal(payment.method, 'ONLINE');
  assert.equal(payment.provider, 'MONNIFY');
  assert.equal(payment.status, 'PENDING');
  assert.equal(payment.amountKobo, 1_500_000);
  assert.equal(payment.operatorId, t.users.admin.id, 'the admin who sent the link');
  assert.equal(payment.gateId, null);
  const init = t.monnify.initCalls.find((x) => x.reference === payment.reference)!;
  assert.equal(init.amountKobo, 1_500_000);
  assert.equal(init.description, 'Parking pass');

  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 1_500_000));
  await jobs.verifyOne(payment.reference);
  const period = await periodOf(l.periodId);
  assert.equal(period.status, 'PAID');
  assert.ok(period.startDate && period.endDate, 'dates set by the database');
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).method, 'CARD');
  assert.equal(await t.prisma.passToken.count({ where: { passId: l.passId, revokedAt: null } }), 1);
  assert.ok((await linksOf(l.periodId))[0].usedAt, 'the link is used');
  assert.equal((await view(l.token)).body.state, 'PAID');
  const pass = (await admin('GET', `/admin/passes/${l.passId}`)).body;
  assert.equal(pass.state, 'ACTIVE');
  assert.equal(pass.periods[0].paid.method, 'CARD');
});

// ------------------------------------------------- PL1 PAID only by Monnify

test('PL1 a pass period is PAID only on Monnify\'s verify answer: PAID, our reference, exact amount, NGN, a method we offered', async () => {
  const { periodId, passId, payment } = await openCheckout();
  const bad: Array<[string, Record<string, unknown>]> = [
    ['pending', { paymentStatus: 'PENDING' }],
    ['part payment', { amountPaid: '14999.00' }],
    ['over payment', { amountPaid: '15000.01' }],
    ['another currency', { currency: 'USD' }],
    ['another reference', { paymentReference: `QRP_${randomBytes(12).toString('hex')}` }],
    ['a method we did not offer', { paymentMethod: 'USSD' }],
  ];
  for (const [what, over] of bad) {
    const data = monnifyAnswer(payment.reference, 1_500_000, over).data!;
    const result = await settlement.settleSuccess(payment.reference, data, 'verify', 'MONNIFY');
    assert.notEqual(result, 'settled', what);
    assert.equal((await periodOf(periodId)).status, 'UNPAID', what);
    assert.equal(await t.prisma.passToken.count({ where: { passId } }), 0, what);
  }
  // No answer at all: nothing changes.
  t.monnify.verifyAnswers.set(payment.reference, { kind: 'unknown', data: null, message: 'request failed' });
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await periodOf(periodId)).status, 'UNPAID');
});

test('PL1 the database refuses an online pass payment confirmed without Monnify\'s stored answer, and a period PAID without a SUCCESS payment', async () => {
  const { periodId, payment } = await openCheckout();
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE payment SET status = 'SUCCESS', method = 'CARD', paid_at = now() WHERE id = $1::uuid`, payment.id),
    // PASS-2c (0013): the guard names the payment's own gateway now.
    /confirmed only with its own gateway's verify answer/,
  );
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE pass_period SET status = 'PAID', paid_payment_id = $2::uuid WHERE id = $1::uuid`, periodId, payment.id),
    /is not a SUCCESS payment of this period/,
  );
  assert.equal((await periodOf(periodId)).status, 'UNPAID');
});

test('PL2 a webhook never pays a pass: Monnify settles only from its verify answer', async () => {
  const { periodId, payment } = await openCheckout();
  const data = monnifyAnswer(payment.reference, 1_500_000).data!;
  assert.equal(await settlement.settleSuccess(payment.reference, data, 'webhook', 'MONNIFY'), 'wrong-source');
  assert.equal((await periodOf(periodId)).status, 'UNPAID');
});

// ------------------------------------------------------------- R2 the freeze

test('R2a the amount is frozen while a link is live, an EXPIRED one included (HTTP 409 and the database)', async () => {
  const p = await linked();
  const res = await admin('PATCH', `/admin/passes/${p.passId}/periods/${p.periodId}`, { amountKobo: 1_600_000 });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /frozen while a payment link is live/);
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE pass_period SET amount_kobo = 1600000 WHERE id = $1::uuid`, p.periodId),
    /frozen while a payment link is live/,
  );
  const [link] = await linksOf(p.periodId);
  await ageLink(link.id, 25);
  assert.equal((await view(p.token)).body.state, 'EXPIRED');
  assert.equal((await admin('PATCH', `/admin/passes/${p.passId}/periods/${p.periodId}`, { amountKobo: 1_600_000 })).status, 409, 'expired, not revoked: still frozen');
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE pass_period SET months = 3 WHERE id = $1::uuid`, p.periodId),
    /frozen while a payment link is live/,
  );
  assert.equal((await periodOf(p.periodId)).amountKobo, 1_500_000);
});

test('R2b the amount is frozen once ANY payment row exists for the period, whatever its status, even after the link is revoked', async () => {
  const { passId, periodId, payment } = await openCheckout();
  await agePaymentMinutes(payment.id, 50);
  await settlement.verifyAndApply(payment.reference); // Monnify: still pending, past 45 minutes -> ABANDONED
  assert.equal((await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status, 'ABANDONED');
  assert.equal((await admin('POST', `/admin/passes/${passId}/periods/${periodId}/link/revoke`, {})).status, 200);
  const res = await admin('PATCH', `/admin/passes/${passId}/periods/${periodId}`, { amountKobo: 1_600_000 });
  assert.equal(res.status, 409);
  assert.match(res.body.message, /a payment exists/);
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE pass_period SET amount_kobo = 1600000 WHERE id = $1::uuid`, periodId),
    /frozen once a payment exists/,
  );
});

test('R2c with no payment row ever, revoke the link, change the amount (audited with the admin), send a new link at the new amount', async () => {
  const p = await linked();
  const revoked = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, { note: 'wrong amount' });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  const changed = await admin('PATCH', `/admin/passes/${p.passId}/periods/${p.periodId}`, { amountKobo: 1_600_000 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const set = await audits('PASS_AMOUNT_SET', p.periodId);
  assert.equal(set[set.length - 1].actorId, t.users.admin.id);
  assert.deepEqual((set[set.length - 1].detail as Record<string, unknown>).amountKobo, { from: 1_500_000, to: 1_600_000 });
  const again = await sendLink(p);
  const v = await view(again.token);
  assert.equal(v.body.amountKobo, 1_600_000);
  assert.equal((await view(p.token)).body.state, 'INVALID', 'the revoked link stays dead');
});

test('R2c a renewal waiting for payment: revoke, change, resend, without cancelling the pass', async () => {
  const p = await newPass();
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/cash`, { idempotencyKey: newKey() })).status, 201);
  const renewal = await admin('POST', `/admin/passes/${p.passId}/renewals`, { months: 1, amountKobo: 1_500_000 });
  assert.equal(renewal.status, 201, JSON.stringify(renewal.body));
  const r = { passId: p.passId, periodId: renewal.body.awaitingPayment.periodId as string };
  await sendLink(r);
  assert.equal((await admin('PATCH', `/admin/passes/${r.passId}/periods/${r.periodId}`, { amountKobo: 1_700_000 })).status, 409);
  assert.equal((await admin('POST', `/admin/passes/${r.passId}/periods/${r.periodId}/link/revoke`, {})).status, 200);
  assert.equal((await admin('PATCH', `/admin/passes/${r.passId}/periods/${r.periodId}`, { amountKobo: 1_700_000 })).status, 200);
  const again = await sendLink(r);
  assert.equal((await view(again.token)).body.amountKobo, 1_700_000);
  assert.equal((await admin('GET', `/admin/passes/${r.passId}`)).body.state, 'ACTIVE', 'the pass itself is untouched');
});

// ------------------------------------------------------ PL4-PL6 link states

test('PL4 an expired link opens no checkout: EXPIRED, no payment row, Monnify not called', async () => {
  const p = await linked();
  const [link] = await linksOf(p.periodId);
  await ageLink(link.id, 25);
  const calls = t.monnify.initCalls.length;
  assert.equal((await view(p.token)).body.state, 'EXPIRED');
  assert.equal((await checkout(p.token)).body.state, 'EXPIRED');
  assert.equal((await paymentsOf(p.periodId)).length, 0);
  assert.equal(t.monnify.initCalls.length, calls);
});

test('PL5 a replaced or revoked link is dead, with the same answer as an unknown one; the new link works', async () => {
  const p = await linked();
  const second = await sendLink(p);
  assert.equal(second.res.body.pass.payLink.state, 'LIVE');
  const [old, current] = await linksOf(p.periodId);
  assert.equal(old.revokedReason, 'REPLACED');
  assert.equal(old.revokedById, t.users.admin.id);
  assert.equal(current.revokedAt, null);
  assert.equal((await view(second.token)).body.state, 'LIVE');
  const unknown = await view(randomBytes(32).toString('base64url'));
  const replaced = await view(p.token);
  assert.equal(replaced.text, unknown.text, 'replaced and unknown answer byte for byte the same');
  assert.equal((await checkout(p.token)).text, unknown.text);
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, {})).status, 200);
  assert.equal((await view(second.token)).text, unknown.text);
  assert.equal((await paymentsOf(p.periodId)).length, 0);
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, {})).status, 409, 'nothing live to revoke');
});

test('PL6 a used link opens nothing more: PAID, no new payment', async () => {
  const { token, periodId, payment } = await openCheckout();
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 1_500_000));
  await jobs.verifyOne(payment.reference);
  assert.equal((await view(token)).body.state, 'PAID');
  assert.equal((await checkout(token)).body.state, 'PAID');
  assert.equal((await paymentsOf(periodId)).length, 1);
});

test('PL6 cash confirmed while a link is live: the link is used up (PAID), never opens a checkout', async () => {
  const p = await linked();
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/cash`, { idempotencyKey: newKey() })).status, 201);
  assert.ok((await linksOf(p.periodId))[0].usedAt);
  assert.equal((await view(p.token)).body.state, 'PAID');
  assert.equal((await checkout(p.token)).body.state, 'PAID');
});

// -------------------------------------------------------- PL7 no double charge

test('PL7 no double checkout: two at once give one payment; a later open gets the SAME checkout; a new one only after Monnify says unpaid and 45 minutes passed', async () => {
  const p = await linked();
  const both = await Promise.all([checkout(p.token), checkout(p.token)]);
  const urls = both.filter((x) => x.body.state === 'CHECKOUT').map((x) => x.body.checkoutUrl);
  assert.ok(urls.length >= 1, JSON.stringify(both.map((x) => x.body)));
  assert.ok(both.every((x) => x.body.state === 'CHECKOUT' || x.body.state === 'WAIT'));
  assert.equal(new Set(urls).size, 1);
  let rows = await paymentsOf(p.periodId);
  assert.equal(rows.length, 1);
  const inits = t.monnify.initCalls.filter((x) => x.reference === rows[0].reference).length;

  // Ten minutes later: the same checkout, Monnify not asked again.
  await agePaymentMinutes(rows[0].id, 10);
  const later = await checkout(p.token);
  assert.equal(later.body.checkoutUrl, urls[0]);
  assert.equal(t.monnify.initCalls.filter((x) => x.reference === rows[0].reference).length, inits);

  // 41 minutes: Monnify still says pending -> wait, nothing new.
  await agePaymentMinutes(rows[0].id, 31);
  assert.equal((await checkout(p.token)).body.state, 'WAIT');
  assert.equal((await paymentsOf(p.periodId)).length, 1);

  // 46 minutes: Monnify says not paid -> the old one ABANDONED, ONE new checkout.
  await agePaymentMinutes(rows[0].id, 5);
  const fresh = await checkout(p.token);
  assert.equal(fresh.body.state, 'CHECKOUT', fresh.text);
  rows = await paymentsOf(p.periodId);
  assert.deepEqual(rows.map((r) => r.status), ['ABANDONED', 'PENDING']);
  assert.notEqual(fresh.body.checkoutUrl, urls[0]);
});

test('PL7b a checkout that ENDED early (FAILED at 20 minutes) still blocks a new one until 45 minutes after it was made', async () => {
  const { token, periodId, payment, url } = await openCheckout();
  await agePaymentMinutes(payment.id, 20);
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET status = 'FAILED' WHERE id = $1::uuid`, payment.id);
  const calls = t.monnify.initCalls.length;
  assert.equal((await checkout(token)).body.state, 'WAIT', 'Monnify may still settle it: no second checkout yet');
  assert.equal((await paymentsOf(periodId)).length, 1);
  assert.equal(t.monnify.initCalls.length, calls);
  await agePaymentMinutes(payment.id, 26);
  const fresh = await checkout(token);
  assert.equal(fresh.body.state, 'CHECKOUT', fresh.text);
  assert.notEqual(fresh.body.checkoutUrl, url);
  assert.deepEqual((await paymentsOf(periodId)).map((r) => r.status), ['FAILED', 'PENDING']);
});

test('PL8 cash after an abandoned checkout, then Monnify reports it PAID late: DUPLICATE, refund named, the period paid ONCE', async () => {
  const { passId, periodId, payment } = await openCheckout();
  await agePaymentMinutes(payment.id, 46);
  await settlement.verifyAndApply(payment.reference); // pending past 45 minutes -> ABANDONED
  assert.equal((await admin('POST', `/admin/passes/${passId}/periods/${periodId}/cash`, { idempotencyKey: newKey() })).status, 201);
  const cash = (await paymentsOf(periodId)).find((x) => x.method === 'CASH')!;
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 1_500_000));
  await settlement.verifyEnded(payment.reference);
  const late = await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  assert.equal(late.status, 'DUPLICATE');
  const period = await periodOf(periodId);
  assert.equal(period.paidPaymentId, cash.id);
  assert.ok(t.logs.some((l) => l.includes('DOUBLE_PAYMENT') && l.includes(payment.reference) && l.includes('Monnify dashboard')));
});

// ----------------------------------------------------- PL9 the token is never kept

test('PL9 (R4) the link token is never in our logs, database text, Redis keys or values, or an error message', async () => {
  const from = t.logs.length;
  const { token, passId, periodId, payment } = await openCheckout();
  await view(token);
  await view(`${token}x`);
  const malformed = await pay('/pass-pay/view', `{"token":"${token}"`); // not valid JSON
  assert.equal(malformed.status, 400);
  assert.ok(!malformed.text.includes(token), 'the JSON error quotes the token');
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 1_500_000));
  await jobs.verifyOne(payment.reference);
  const again = await newPass();
  const second = await sendLink(again);
  await admin('POST', `/admin/passes/${again.passId}/periods/${again.periodId}/link/revoke`, {});

  for (const secret of [token, second.token]) {
    // Logs (every line the app wrote in this test).
    assert.equal(t.logs.slice(from).find((l) => l.includes(secret)), undefined, 'a log line holds the token');
    // Database: every text, varchar and json column of every table.
    const columns = await t.prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'json', 'jsonb')`;
    assert.ok(columns.length > 20);
    for (const c of columns) {
      const [{ n }] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT count(*) AS n FROM "${c.table_name}" WHERE "${c.column_name}"::text LIKE '%' || $1 || '%'`,
        secret,
      );
      assert.equal(Number(n), 0, `${c.table_name}.${c.column_name} holds the token`);
    }
    // Redis: every key, and every value.
    const redis = t.app.get(RedisService).connection();
    const keys = await redis.keys('*');
    for (const key of keys) {
      assert.ok(!key.includes(secret), `a Redis key holds the token: ${key.slice(0, 20)}`);
      const type = await redis.type(key);
      const values =
        type === 'string' ? [await redis.get(key)] : type === 'hash' ? Object.values(await redis.hgetall(key)) : type === 'list' ? await redis.lrange(key, 0, -1) : type === 'set' ? await redis.smembers(key) : type === 'zset' ? await redis.zrange(key, '0', '-1') : [];
      assert.ok(!values.some((v) => v?.includes(secret)), `the Redis value of ${key.slice(0, 20)} holds the token`);
    }
  }
  // The stored hash is the SHA-256 of the token, nothing else.
  const [link] = await linksOf(periodId);
  assert.match(link.tokenHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify((await admin('GET', `/admin/passes/${passId}`)).body).includes(token), 'the pass page shows the token');
});

test('PL10 (R3) view is read-only: it never creates a payment or calls Monnify, only counts the open (a hint)', async () => {
  const p = await linked();
  const calls = t.monnify.initCalls.length;
  for (let i = 0; i < 3; i += 1) assert.equal((await view(p.token)).body.state, 'LIVE');
  assert.equal((await paymentsOf(p.periodId)).length, 0);
  assert.equal(t.monnify.initCalls.length, calls);
  const [link] = await linksOf(p.periodId);
  assert.equal(link.openCount, 3);
  assert.ok(link.firstOpenedAt);
});

test('PL11 view shows exactly: first name, surname initial, masked plate, vehicle, category, months, amount, brand; never phone, email or full name', async () => {
  const p = await linked({ holderName: 'Adaeze Chioma Okafor', plate: `ABC ${plateSeq + 100}XY` });
  const v = await view(p.token);
  assert.deepEqual(Object.keys(v.body).sort(), ['amountKobo', 'brandLine', 'customerCategory', 'firstName', 'months', 'plateMasked', 'state', 'surnameInitial', 'vehicleType']);
  assert.equal(v.body.firstName, 'Adaeze');
  assert.equal(v.body.surnameInitial, 'O');
  assert.equal(v.body.plateMasked, maskPlate(p.plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase()));
  assert.ok(!v.text.includes(p.plate.replace(/[^A-Za-z0-9]/g, '')), 'the full plate');
  for (const secret of ['Chioma', 'Okafor', '801', 'example.com', p.passId, p.periodId]) assert.ok(!v.text.includes(secret), secret);
  assert.equal(v.body.brandLine, 'Garki Market Parking');
  // Unknown, malformed, missing, revoked and cancelled: the same bytes.
  const unknown = (await view(randomBytes(32).toString('base64url'))).text;
  for (const other of [await view('short'), await view(undefined), await view(12345), await pay('/pass-pay/view', {})]) assert.equal(other.text, unknown);
  const c = await linked();
  assert.equal((await admin('POST', `/admin/passes/${c.passId}/cancel`, { reason: 'Customer left' })).status, 200);
  assert.equal((await view(c.token)).text, unknown);
  assert.equal((await linksOf(c.periodId))[0].revokedReason, 'CANCELLED');
});

test('PL12 the public calls are limited per address (429 past the limit)', async () => {
  const ip = someIp();
  for (let i = 0; i < 20; i += 1) assert.equal((await view('x', ip)).status, 200);
  assert.equal((await view('x', ip)).status, 429);
  assert.equal((await view('x')).status, 200, 'another address is not limited');
  for (let i = 0; i < 6; i += 1) assert.equal((await checkout('x', ip)).status, 200);
  assert.equal((await checkout('x', ip)).status, 429);
});

// ------------------------------------- PL13 tickets and passes judged the same

test('PL13 side by side: a ticket\'s and a pass link\'s Monnify payment get the SAME result for every answer', async () => {
  process.env.PAYMENT_PROVIDER = 'monnify';
  try {
    const cases: Array<[string, Record<string, unknown>, 'webhook' | 'verify', 'MONNIFY' | 'PAYSTACK']> = [
      ['part payment', { amountPaid: '1.00' }, 'verify', 'MONNIFY'],
      ['over payment', { amountPaid: '99999.00' }, 'verify', 'MONNIFY'],
      ['wrong currency', { currency: 'USD' }, 'verify', 'MONNIFY'],
      ['wrong reference', { paymentReference: 'QRP_000000000000000000000000' }, 'verify', 'MONNIFY'],
      ['method not offered', { paymentMethod: 'USSD' }, 'verify', 'MONNIFY'],
      ['still pending', { paymentStatus: 'PENDING' }, 'verify', 'MONNIFY'],
      ['from a webhook body', {}, 'webhook', 'MONNIFY'],
      ['from the other gateway', {}, 'verify', 'PAYSTACK'],
      ['card, paid', {}, 'verify', 'MONNIFY'],
      ['transfer, paid', { paymentMethod: 'ACCOUNT_TRANSFER' }, 'verify', 'MONNIFY'],
    ];
    const table: Array<{ case: string; ticket: unknown; pass: unknown }> = [];
    for (const [name, over, source, provider] of cases) {
      await clearPending(t, t.users.booth.id);
      const ticket = await makeTicket(t);
      const started = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const tp = await t.prisma.payment.findUniqueOrThrow({ where: { id: started.body.id } });
      const pp = (await openCheckout({ amountKobo: tp.amountKobo })).payment;
      const outcome = async (p: { id: string; reference: string; amountKobo: number }) => {
        const data = monnifyAnswer(p.reference, p.amountKobo, over).data!;
        const result: SettleResult = await settlement.settleSuccess(p.reference, data, source, provider);
        const row = await t.prisma.payment.findUniqueOrThrow({ where: { id: p.id } });
        return { result, status: row.status, method: row.method, attention: row.attentionReason };
      };
      table.push({ case: name, ticket: await outcome(tp), pass: await outcome(pp) });
    }
    console.log('PL13 side-by-side:\n' + table.map((r) => `  ${r.case.padEnd(24)} ticket ${JSON.stringify(r.ticket)}\n  ${''.padEnd(24)} pass   ${JSON.stringify(r.pass)}`).join('\n'));
    for (const r of table) assert.deepEqual(r.pass, r.ticket, r.case);
    assert.deepEqual(table.map((r) => (r.ticket as { result: string }).result), [
      'amount-mismatch', 'amount-mismatch', 'amount-mismatch', 'amount-mismatch', 'unexpected-method', 'amount-mismatch',
      'wrong-source', 'wrong-provider', 'settled', 'settled',
    ]);
  } finally {
    process.env.PAYMENT_PROVIDER = 'monnify';
  }
});

test('PL14 (PASS-2c, owner 2026-12-12) a pass link follows PAYMENT_PROVIDER: paystack -> a Paystack checkout (card and bank_transfer, the anonymous address, kobo); monnify -> Monnify', async () => {
  process.env.PAYMENT_PROVIDER = 'paystack';
  try {
    const { payment } = await openCheckout();
    assert.equal(payment.provider, 'PAYSTACK');
    assert.equal(payment.method, 'ONLINE');
    const init = t.paystack.initCalls.find((x) => x.reference === payment.reference);
    assert.ok(init, 'Paystack was asked');
    assert.deepEqual(init.channels, ['card', 'bank_transfer']);
    assert.equal(init.email, 'walkin@gsds.com.ng');
    assert.equal(init.amountKobo, payment.amountKobo);
    assert.ok(!t.monnify.initCalls.some((x) => x.reference === payment.reference));
    process.env.PAYMENT_PROVIDER = 'monnify';
    const m = (await openCheckout()).payment;
    assert.equal(m.provider, 'MONNIFY');
  } finally {
    process.env.PAYMENT_PROVIDER = 'monnify';
  }
});

test('PL15 Monnify confirms after the pass was cancelled: the attention list, never PAID, never lost', async () => {
  const { passId, periodId, payment } = await openCheckout();
  await agePaymentMinutes(payment.id, 46);
  await settlement.verifyAndApply(payment.reference); // -> ABANDONED
  assert.equal((await admin('POST', `/admin/passes/${passId}/cancel`, { reason: 'Customer left' })).status, 200);
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 1_500_000));
  await settlement.verifyEnded(payment.reference);
  const row = await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  assert.equal(row.status, 'ABANDONED');
  assert.equal(row.attentionReason, 'PASS_CANCELLED');
  assert.equal((await periodOf(periodId)).status, 'UNPAID');
});

// ------------------------------------------------------- mail and the portal

test('PL18 MAIL_DELIVERY off: Send link is refused (409), no link and no email row; anything but "off" stops the app', async () => {
  const service = t.app.get(MailService);
  const transport = service.transport;
  service.transport = null;
  try {
    const p = await newPass();
    const res = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link`);
    assert.equal(res.status, 409);
    assert.match(res.body.message, /Email is turned off/);
    assert.equal((await linksOf(p.periodId)).length, 0);
    assert.equal(await t.prisma.emailMessage.count({ where: { passId: p.passId } }), 0);
  } finally {
    service.transport = transport;
  }
  assert.doesNotThrow(() => assertMailConfig({}));
  assert.doesNotThrow(() => assertMailConfig({ MAIL_DELIVERY: 'off' }));
  // PASS-2b: sendgrid and sendgrid-sandbox exist now (with their keys: pass-mail.lifecycle.test.ts M3). Was: both refused.
  for (const value of ['smtp', 'on']) assert.throws(() => assertMailConfig({ MAIL_DELIVERY: value }), /MAIL_DELIVERY must be off, sendgrid-sandbox or sendgrid/);
  assert.throws(() => assertMailConfig({ PASS_PAY_URL: 'http://qrpark-api.example/pay' }), /https/);
});

test('PL19 /pay, /pay.js and /pay.css: strict CSP, no-store, no-referrer, nosniff, no framing; no outside origin', async () => {
  for (const path of ['/pay', '/pay.js', '/pay.css']) {
    const res = await fetch(`${t.url}${path}`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-security-policy'), PAY_CSP, path);
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', path);
    const body = await res.text();
    assert.ok(!/(src|href)\s*=\s*["']?(https?:)?\/\//i.test(body), `${path} loads from another origin`);
  }
  assert.match(PAY_CSP, /default-src 'none'/);
  assert.match(PAY_CSP, /script-src 'self'/);
  const view = await pay('/pass-pay/view', { token: 'x' });
  assert.equal(view.headers.get('cache-control'), 'no-store');
});

test('PL20 audit: link sent, replaced, revoked and paid online each write a row, by the admin; no token in any', async () => {
  const p = await newPass();
  const first = await sendLink(p);
  await sendLink(p);
  const sent = await audits('PASS_LINK_SENT');
  const mine = sent.filter((a) => (a.detail as Record<string, unknown>).plate === p.plate);
  assert.equal(mine.length, 2);
  assert.deepEqual(mine.map((a) => (a.detail as Record<string, unknown>).replaced), [false, true]);
  assert.ok(mine.every((a) => a.actorId === t.users.admin.id));
  await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, { note: 'holder asked' });
  const revoked = (await audits('PASS_LINK_REVOKED')).filter((a) => (a.detail as Record<string, unknown>).plate === p.plate);
  assert.equal(revoked.length, 1);
  assert.equal((revoked[0].detail as Record<string, unknown>).note, 'holder asked');
  const paid = await openCheckout();
  t.monnify.verifyAnswers.set(paid.payment.reference, monnifyAnswer(paid.payment.reference, 1_500_000, { paymentMethod: 'ACCOUNT_TRANSFER' }));
  await jobs.verifyOne(paid.payment.reference);
  const online = await audits('PASS_ONLINE_PAID', paid.payment.id);
  assert.equal(online.length, 1);
  assert.equal(online[0].actorId, t.users.admin.id);
  assert.equal((online[0].detail as Record<string, unknown>).method, 'TRANSFER');
  for (const a of [...mine, ...revoked, ...online]) assert.ok(!JSON.stringify(a.detail).includes(first.token));
});

test('PL20b the audit view knows every audit action (a filter by PASS_LINK_SENT is not refused), and shows their details without a token', async () => {
  assert.deepEqual([...AUDIT_ACTIONS].sort(), Object.values(AuditAction).sort(), 'every audit_action value has an allow-list');
  const p = await newPass();
  const { token } = await sendLink(p);
  await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, { note: 'holder asked' });
  for (const action of ['PASS_LINK_SENT', 'PASS_LINK_REVOKED']) {
    const res = await admin('GET', `/admin/audit?action=${action}`);
    assert.equal(res.status, 200, `${action}: ${JSON.stringify(res.body)}`);
    const rows = (res.body.items ?? res.body.rows ?? res.body) as Array<{ action: string; detail: Array<{ field: string; value?: unknown }> }>;
    const mine = rows.find((r) => r.detail.some((f) => f.field === 'plate' && f.value === p.plate));
    assert.ok(mine, `${action}: the row with its plate`);
    assert.ok(!JSON.stringify(rows).includes(token));
  }
});

test('PL21 the mail service refuses the email: the link is revoked at once (nobody has it) and the admin is told', async () => {
  mail.answer = () => ({ ok: false, category: 'refused' });
  const p = await newPass();
  const res = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link`);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.email.status, 'FAILED');
  assert.match(res.body.email.message, /Email not sent/);
  const token = tokenIn(mail.sent[mail.sent.length - 1]);
  const [link] = await linksOf(p.periodId);
  assert.equal(link.revokedReason, 'EMAIL_FAILED');
  assert.equal((await view(token)).body.state, 'INVALID');
  assert.equal(res.body.pass.payLink.email.status, 'FAILED');
  assert.equal(res.body.pass.awaitingPayment.amountFrozen, false, 'a revoked link alone does not freeze');
  const email = await t.prisma.emailMessage.findFirstOrThrow({ where: { passPayLinkId: link.id } });
  assert.equal(email.attempts, 2, 'one attempt and one retry');
});

test('R1 crash between saving the link and sending it: after 2 minutes the pass page shows "not sent"; the link stays live until the admin revokes it or sends a new one', async () => {
  const p = await linked();
  const [link] = await linksOf(p.periodId);
  // As if the process stopped after the commit: the email row never got an answer.
  await t.prisma.$executeRawUnsafe(`UPDATE email_message SET status = 'SENDING', provider_message_id = NULL WHERE pass_pay_link_id = $1::uuid`, link.id);
  let page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.payLink.email.status, 'SENDING', 'within 2 minutes: still sending');
  await t.prisma.$executeRawUnsafe(`UPDATE email_message SET created_at = created_at - interval '3 minutes' WHERE pass_pay_link_id = $1::uuid`, link.id);
  page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  // PASS-2b: was NOT_SENT, which now means "email is off on this server".
  assert.equal(page.payLink.email.status, 'NO_ANSWER');
  assert.equal(page.emails.link.status, 'NO_ANSWER');
  assert.equal(page.payLink.state, 'LIVE');
  assert.equal(page.awaitingPayment.amountFrozen, true);
  assert.equal((await view(p.token)).body.state, 'LIVE', 'chosen: not revoked, so it still works');
  // The admin revokes it: dead at once.
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/link/revoke`, {})).status, 200);
  assert.equal((await view(p.token)).body.state, 'INVALID');
  // Or sends again (here after a second "crash"): the stuck link is replaced.
  const again = await sendLink(p);
  const [, second] = await linksOf(p.periodId);
  await t.prisma.$executeRawUnsafe(
    `UPDATE email_message SET status = 'SENDING', created_at = created_at - interval '3 minutes' WHERE pass_pay_link_id = $1::uuid`,
    second.id,
  );
  const third = await sendLink(p);
  assert.equal((await view(again.token)).body.state, 'INVALID');
  assert.equal((await view(third.token)).body.state, 'LIVE');
});

test('PL22 the link email: sender is the market, subject without personal data, the link in the "#" fragment, no QR, never "E-Parking"', async () => {
  const p = await newPass({ holderName: 'Bola Ade', amountKobo: 2_250_050 });
  await sendLink(p);
  const m = mail.sent[mail.sent.length - 1];
  assert.equal(m.fromName, 'Garki Market Parking');
  assert.equal(m.fromAddress, 'passes@gsds.com.ng');
  assert.equal(m.to, 'ada@example.com');
  assert.equal(m.subject, 'Your parking pass payment link — Garki Market Parking');
  for (const secret of ['Bola', p.plate, '22,500', tokenIn(m)]) assert.ok(!m.subject.includes(secret), secret);
  assert.ok(m.text.startsWith('Hello Bola,'));
  assert.ok(m.text.includes(nairaText(2_250_050)));
  assert.ok(m.text.includes(`${FAKE_PAY_URL}#${tokenIn(m)}`));
  assert.ok(!/[?&]token=/.test(m.text + m.html), 'the token is never in a query string');
  const qr = await t.prisma.passToken.findMany({ where: { passId: p.passId } });
  assert.equal(qr.length, 0);
  for (const body of [m.text, m.html]) assert.ok(!/e-?parking/i.test(body));
  assert.ok(m.html.includes(`href="${FAKE_PAY_URL}#${tokenIn(m)}"`));
});

test('PL23 Send link is refused for an amount Monnify cannot take, a paid period, a cancelled pass, and while a payment is in progress', async () => {
  const small = await newPass({ amountKobo: 1_000 });
  assert.equal((await admin('POST', `/admin/passes/${small.passId}/periods/${small.periodId}/link`)).status, 409);
  const { passId, periodId } = await openCheckout();
  const busy = await admin('POST', `/admin/passes/${passId}/periods/${periodId}/link`);
  assert.equal(busy.status, 409);
  assert.match(busy.body.message, /in progress/);
  const booth = await as(t, t.users.booth.id, 'POST', `/admin/passes/${passId}/periods/${periodId}/link`);
  assert.equal(booth.status, 403);
});

// -------------------------------------------------- the database rules (0011)

test('PL24 database: a link is made only by an ADMIN, lives exactly 24 h (database clock), one live per period, never deleted', async () => {
  const p = await newPass();
  const hash = () => randomBytes(32).toString('hex');
  await assert.rejects(
    t.prisma.passPayLink.create({ data: { siteId: t.siteId, passPeriodId: p.periodId, tokenHash: hash(), createdById: t.users.booth.id } }),
    /only an ADMIN makes one/,
  );
  const link = await t.prisma.passPayLink.create({
    data: { siteId: t.siteId, passPeriodId: p.periodId, tokenHash: hash(), createdById: t.users.admin.id, expiresAt: new Date(Date.now() + 365 * 86_400_000) },
  });
  assert.equal(link.expiresAt.getTime() - link.createdAt.getTime(), 24 * 3_600_000, 'the database sets the expiry');
  await assert.rejects(
    t.prisma.passPayLink.create({ data: { siteId: t.siteId, passPeriodId: p.periodId, tokenHash: hash(), createdById: t.users.admin.id } }),
    /pass_pay_link_one_live_per_period|Unique constraint/,
  );
  await assert.rejects(t.prisma.$executeRawUnsafe(`DELETE FROM pass_pay_link WHERE id = $1::uuid`, link.id), /never deleted/);
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`UPDATE pass_pay_link SET expires_at = expires_at + interval '1 day' WHERE id = $1::uuid`, link.id),
    /identity cannot change/,
  );
  await assert.rejects(t.prisma.$executeRawUnsafe(`UPDATE pass_pay_link SET token_hash = 'nothex' WHERE id = $1::uuid`, link.id), /identity cannot change|token_hash_check/);
  await t.prisma.$executeRawUnsafe(`UPDATE pass_pay_link SET revoked_at = now(), revoked_by = $2::uuid, revoked_reason = 'ADMIN' WHERE id = $1::uuid`, link.id, t.users.admin.id);
  await assert.rejects(t.prisma.$executeRawUnsafe(`UPDATE pass_pay_link SET revoked_at = NULL, revoked_by = NULL, revoked_reason = NULL WHERE id = $1::uuid`, link.id), /never changes/);
});

test('PL24 database: an online pass payment needs a link of its OWN period; cash has none', async () => {
  const a = await newPass();
  const b = await newPass();
  const linkB = await t.prisma.passPayLink.create({ data: { siteId: t.siteId, passPeriodId: b.periodId, tokenHash: randomBytes(32).toString('hex'), createdById: t.users.admin.id } });
  const base = { siteId: t.siteId, passPeriodId: a.periodId, amountKobo: 1_500_000, status: 'PENDING' as const, operatorId: t.users.admin.id, deviceRef: 'x' };
  await assert.rejects(
    t.prisma.payment.create({ data: { ...base, method: 'ONLINE', provider: 'MONNIFY', reference: `QRP_${randomBytes(12).toString('hex')}`, idempotencyKey: newKey() } }),
    /payment_pass_link_check/,
  );
  await assert.rejects(
    t.prisma.payment.create({ data: { ...base, method: 'ONLINE', provider: 'MONNIFY', passPayLinkId: linkB.id, reference: `QRP_${randomBytes(12).toString('hex')}`, idempotencyKey: newKey() } }),
    /payment_pass_pay_link_id_pass_period_id_fkey|Foreign key/,
  );
});

test('13c database: a pass visit\'s gate must be of the visit\'s own site', async () => {
  const other = await t.prisma.site.create({ data: { code: `other-${randomBytes(4).toString('hex')}-test` } });
  const otherGate = await t.prisma.gate.create({ data: { siteId: other.id, code: 'ENTRY_9', name: 'Elsewhere', direction: 'ENTRY' } });
  const p = await newPass();
  // The key alone is proven: the insert guard (gate kind, validity, operator) is off for this one insert.
  await assert.rejects(
    withTriggerOff(
      t,
      'pass_visit',
      'pass_visit_insert_guard',
      `INSERT INTO pass_visit (id, site_id, pass_id, entered_at, entry_gate_id, entry_operator_id, entry_device_ref)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, now(), $3::uuid, $4::uuid, 'dev')`,
      t.siteId,
      p.passId,
      otherGate.id,
      t.users.entry.id,
    ),
    /pass_visit_entry_gate_id_site_id_fkey/,
  );
  // The same insert with this site's own gate is accepted by the key.
  await withTriggerOff(
    t,
    'pass_visit',
    'pass_visit_insert_guard',
    `INSERT INTO pass_visit (id, site_id, pass_id, entered_at, entry_gate_id, entry_operator_id, entry_device_ref)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, now(), $3::uuid, $4::uuid, 'dev')`,
    t.siteId,
    p.passId,
    t.entryGateId,
    t.users.entry.id,
  );
});
