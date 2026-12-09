import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { bootTestApp, call, type TestApp } from '../test-support/app';
import { postWebhook, successData } from '../test-support/paystack';
import { monnifyAnswer, MONNIFY_CHECKOUT_PREFIX } from '../test-support/monnify';
import { agePayment, clearPending, startCard } from '../test-support/payments';
import { as, makeTicket, newKey } from '../test-support/tickets';
import { SettlementService } from './settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { RedisService } from '../redis.service';
import { PUBLIC_LIMITS } from '../monnify/public-throttle';

/** A phrase only the static return page contains. */
const RETURN_PAGE_MARKER = 'Hand the device back to the booth operator';

/**
 * PAY-2: Monnify beside Paystack, through the real app over HTTP, with the
 * gateways faked (test-support/paystack.ts, test-support/monnify.ts): no
 * network. Each block names the condition it proves.
 */

let t: TestApp;
let settlement: SettlementService;
let jobs: ReconciliationService;
const MONNIFY_SECRET = randomBytes(16).toString('hex');
const saved = { provider: process.env.PAYMENT_PROVIDER, secret: process.env.MONNIFY_SECRET_KEY, ips: process.env.MONNIFY_WEBHOOK_IPS };

before(async () => {
  delete process.env.PAYMENT_PROVIDER;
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
  delete process.env.PAYMENT_PROVIDER;
  t.monnify.configured = true;
  t.paystack.configured = true;
  t.monnify.verifyAnswers.clear();
  t.paystack.verifyAnswers.clear();
  await clearPending(t, t.users.booth.id);
  await clearThrottle();
});

async function clearThrottle() {
  const redis = t.app.get(RedisService).connection();
  const keys = [...(await redis.keys('pay2:throttle:*')), ...(await redis.keys('pay2:verify-once:*'))];
  if (keys.length) await redis.del(...keys);
}

/** A card payment started with [provider] for a fresh ticket. */
async function startWith(provider: 'paystack' | 'monnify') {
  process.env.PAYMENT_PROVIDER = provider;
  const ticket = await makeTicket(t);
  const res = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
  assert.equal(res.status, 201, `start with ${provider}: ${JSON.stringify(res.body)}`);
  const view = res.body as Record<string, unknown> & { id: string };
  const payment = await t.prisma.payment.findUniqueOrThrow({ where: { id: view.id } });
  return { ticket, payment, view };
}

const rows = async (paymentId: string, ticketId: string) => ({
  payment: await t.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } }),
  ticket: await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticketId } }),
});

function signMonnify(body: string, secret = MONNIFY_SECRET) {
  return createHmac('sha512', secret).update(body).digest('hex');
}
async function postMonnify(body: string, signature: string | null) {
  return fetch(`${t.url}/monnify/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'monnify-signature': signature }) },
    body,
  });
}
const event = (reference: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ eventType: 'SUCCESSFUL_TRANSACTION', eventData: { paymentReference: reference, paymentStatus: 'PAID', amountPaid: 999999, ...over } });

// ------------------------------------------------------------------ start

test('a Monnify card payment records its provider and its checkout; the amount is the ticket fee', async () => {
  const { ticket, payment, view } = await startWith('monnify');
  assert.equal(payment.provider, 'MONNIFY');
  assert.equal(payment.amountKobo, ticket.feeKobo);
  assert.ok(payment.authorizationUrl?.startsWith(MONNIFY_CHECKOUT_PREFIX));
  assert.equal(payment.gatewayReference, `MNFY|${payment.reference.slice(-6)}`);
  assert.equal(view.provider, 'MONNIFY');
  assert.deepEqual(t.monnify.initCalls.at(-1), { reference: payment.reference, amountKobo: ticket.feeKobo });
  // The QR's token is never a gateway reference, id or amount.
  assert.ok(!ticket.token.includes('MNFY') && !ticket.token.includes(payment.reference));
});

test('a refused or mismatched init: ABANDONED, no checkout, the ticket stays UNPAID', async () => {
  process.env.PAYMENT_PROVIDER = 'monnify';
  t.monnify.onInitialize = () => ({ outcome: 'refused', checkoutUrl: null, accessCode: null, gatewayReference: null, message: 'the answer did not match the request' });
  try {
    const ticket = await makeTicket(t);
    const res = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
    assert.equal(res.status, 502);
    const payment = await t.prisma.payment.findFirstOrThrow({ where: { ticketId: ticket.id } });
    assert.equal(payment.status, 'ABANDONED');
    assert.equal(payment.authorizationUrl, null);
    assert.equal((await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).paymentStatus, 'UNPAID');
  } finally {
    t.monnify.onInitialize = (await import('../test-support/monnify')).acceptedMonnifyInit;
  }
});

// ------------------------------------------------------------------ confirm: only an exact PAID

test('Monnify PAID with our exact amount and reference: SUCCESS, ticket PAID, only allow-listed fields stored', async () => {
  const { ticket, payment } = await startWith('monnify');
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo));
  await settlement.verifyAndApply(payment.reference);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.status, 'SUCCESS');
  assert.equal(after.ticket.paymentStatus, 'PAID');
  assert.equal(after.ticket.paidPaymentId, payment.id);
  assert.equal(after.payment.paystackEvent, null);
  assert.ok(!JSON.stringify(after.payment.gatewayEvent).includes('maskedPan'), 'no card details stored');
});

test('an amount below or above ours is never PAID', async () => {
  for (const delta of [-1, 1, -100, 100]) {
    const { ticket, payment } = await startWith('monnify');
    t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo + delta));
    await settlement.verifyAndApply(payment.reference);
    const after = await rows(payment.id, ticket.id);
    assert.equal(after.payment.status, 'PENDING', `delta ${delta}`);
    assert.equal(after.ticket.paymentStatus, 'UNPAID', `delta ${delta}`);
    // TRANSFER-1: money received that is not ours goes to the attention list (never PAID).
    const marked = await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    assert.equal(marked.attentionReason, delta < 0 ? 'PART_PAYMENT' : 'OVER_PAYMENT', `delta ${delta}`);
    assert.ok(t.logs.some((l) => /AMOUNT_MISMATCH|ATTENTION_/.test(l) && l.includes(payment.reference)));
    await clearPending(t, t.users.booth.id);
  }
});

test('DOUBLE_PAYMENT names the payment\'s own gateway: a Monnify duplicate says Monnify, a Paystack one Paystack', async () => {
  for (const provider of ['monnify', 'paystack'] as const) {
    const { ticket, payment } = await startWith(provider);
    await t.prisma.payment.update({ where: { id: payment.id }, data: { status: 'ABANDONED' } });
    const cash = await as(t, t.users.booth.id, 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() });
    assert.equal(cash.status, 201, `${provider}: cash ${JSON.stringify(cash.body)}`);
    if (provider === 'monnify') {
      // Monnify's verify answer for the ended payment, applied as a late check applies it.
      const answer = monnifyAnswer(payment.reference, payment.amountKobo);
      assert.equal(await settlement.settleSuccess(payment.reference, answer.data!, 'verify', 'MONNIFY'), 'duplicate');
    } else {
      assert.equal((await postWebhook(t.url, { event: 'charge.success', data: successData(payment) })).status, 200);
    }
    assert.equal((await rows(payment.id, ticket.id)).payment.status, 'DUPLICATE', provider);
    const line = t.logs.find((l) => l.includes('DOUBLE_PAYMENT') && l.includes(payment.reference));
    assert.ok(line, `${provider}: no DOUBLE_PAYMENT line`);
    const [own, other] = provider === 'monnify' ? ['Monnify', 'Paystack'] : ['Paystack', 'Monnify'];
    assert.ok(line.includes(`${own} confirmed`) && line.includes(`the ${own} dashboard`), `${provider}: the line does not name ${own}`);
    assert.ok(!line.includes(other), `${provider}: the line names ${other}`);
  }
});

test('PENDING, FAILED, REVERSED, EXPIRED, PARTIALLY_PAID and OVERPAID are never PAID', async () => {
  for (const paymentStatus of ['PENDING', 'FAILED', 'REVERSED', 'EXPIRED', 'PARTIALLY_PAID', 'OVERPAID']) {
    const { ticket, payment } = await startWith('monnify');
    t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo, { paymentStatus }));
    await settlement.verifyAndApply(payment.reference);
    const after = await rows(payment.id, ticket.id);
    assert.notEqual(after.payment.status, 'SUCCESS', paymentStatus);
    assert.equal(after.ticket.paymentStatus, 'UNPAID', paymentStatus);
    if (paymentStatus === 'FAILED') assert.equal(after.payment.status, 'FAILED');
    await clearPending(t, t.users.booth.id);
  }
});

test('a PAID answer that names another reference is never PAID', async () => {
  const { ticket, payment } = await startWith('monnify');
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo, { paymentReference: 'QRP_ffffffffffffffffffffffff' }));
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await rows(payment.id, ticket.id)).ticket.paymentStatus, 'UNPAID');
});

// ------------------------------------------------------------------ the webhook

test('a Monnify webhook with a bad or missing signature is rejected and asks for nothing', async () => {
  const { ticket, payment } = await startWith('monnify');
  const body = event(payment.reference);
  const before = t.monnify.verifyCalls.length;
  for (const signature of [null, '', 'a'.repeat(128), signMonnify(body, 'another-secret'), signMonnify(`${body} `)]) {
    assert.equal((await postMonnify(body, signature)).status, 401, String(signature).slice(0, 8));
  }
  assert.equal(t.monnify.verifyCalls.length, before, 'no verify for an unsigned webhook');
  assert.equal((await rows(payment.id, ticket.id)).ticket.paymentStatus, 'UNPAID');
});

test('a well-signed webhook whose body says PAID still verifies, and trusts the verify', async () => {
  const { ticket, payment } = await startWith('monnify');
  // Verify says PENDING: the body's "PAID" changes nothing.
  const body = event(payment.reference, { amountPaid: payment.amountKobo / 100 });
  const before = t.monnify.verifyCalls.length;
  assert.equal((await postMonnify(body, signMonnify(body))).status, 200);
  assert.equal(t.monnify.verifyCalls.length, before + 1, 'the webhook asked Monnify');
  assert.equal(t.monnify.verifyCalls.at(-1), payment.reference);
  assert.equal((await rows(payment.id, ticket.id)).ticket.paymentStatus, 'UNPAID');
  // Verify says PAID: now it settles (the dedupe window is cleared first).
  await clearThrottle();
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo));
  assert.equal((await postMonnify(body, signMonnify(body))).status, 200);
  assert.equal((await rows(payment.id, ticket.id)).ticket.paymentStatus, 'PAID');
});

test('a Paystack-signed webhook never settles a Monnify payment', async () => {
  const { ticket, payment } = await startWith('monnify');
  assert.equal((await postWebhook(t.url, { event: 'charge.success', data: successData(payment) })).status, 200);
  assert.equal((await rows(payment.id, ticket.id)).ticket.paymentStatus, 'UNPAID');
  assert.ok(t.logs.some((l) => l.includes('WRONG_PROVIDER') && l.includes(payment.reference)));
});

// ------------------------------------------------------------------ C: every caller uses payment.provider

test('C: every caller verifies with the payment\'s own provider, whatever the setting says now', async () => {
  const m = await startWith('monnify');
  await clearPending(t, t.users.booth.id);
  const p = await startWith('paystack');
  // Both open again; the setting now points the OTHER way for each.
  await t.prisma.payment.update({ where: { id: m.payment.id }, data: { status: 'ABANDONED' } });
  const askedWrong = () => [
    ...t.paystack.verifyCalls.filter((r) => r === m.payment.reference),
    ...t.monnify.verifyCalls.filter((r) => r === p.payment.reference),
  ];

  for (const setting of ['paystack', 'monnify']) {
    process.env.PAYMENT_PROVIDER = setting;
    const mBefore = t.monnify.verifyCalls.filter((r) => r === m.payment.reference).length;
    const pBefore = t.paystack.verifyCalls.filter((r) => r === p.payment.reference).length;
    await settlement.verifyAndApply(p.payment.reference); // settlement (PENDING)
    await jobs.verifyOne(p.payment.reference); // delayed check
    await settlement.verifyEnded(m.payment.reference); // late check (ended)
    await jobs.verifyOne(m.payment.reference); // delayed check on an ended one
    await agePayment(t, p.payment.id, 1);
    await jobs.sweep(); // the sweep
    assert.ok(t.monnify.verifyCalls.filter((r) => r === m.payment.reference).length > mBefore, `${setting}: Monnify was asked about its payment`);
    assert.ok(t.paystack.verifyCalls.filter((r) => r === p.payment.reference).length > pBefore, `${setting}: Paystack was asked about its payment`);
  }
  // Cancel and the window, for the open Paystack payment, with the setting on monnify.
  process.env.PAYMENT_PROVIDER = 'monnify';
  await agePayment(t, p.payment.id, 30);
  const cancel = await as(t, t.users.booth.id, 'POST', `/payments/${p.payment.id}/cancel`, {});
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  assert.deepEqual(askedWrong(), [], 'a payment was verified with the other provider');
});

test('C: the window check before a new payment asks the OLD payment\'s provider', async () => {
  const old = await startWith('monnify');
  await agePayment(t, old.payment.id, 60);
  process.env.PAYMENT_PROVIDER = 'paystack';
  const before = t.monnify.verifyCalls.length;
  const ticket = await makeTicket(t);
  await startCard(t, t.users.booth.id, { ticketId: ticket.id });
  assert.ok(t.monnify.verifyCalls.slice(before).includes(old.payment.reference), 'the old Monnify payment was asked of Monnify');
  assert.ok(!t.paystack.verifyCalls.includes(old.payment.reference));
});

test('a payment created under one provider is confirmed with that provider after the setting changes', async () => {
  const m = await startWith('monnify');
  process.env.PAYMENT_PROVIDER = 'paystack';
  t.monnify.verifyAnswers.set(m.payment.reference, monnifyAnswer(m.payment.reference, m.payment.amountKobo));
  await settlement.verifyAndApply(m.payment.reference);
  assert.equal((await rows(m.payment.id, m.ticket.id)).ticket.paymentStatus, 'PAID');
  assert.ok(!t.paystack.verifyCalls.includes(m.payment.reference));

  const p = await startWith('paystack');
  process.env.PAYMENT_PROVIDER = 'monnify';
  t.paystack.verifyAnswers.set(p.payment.reference, { kind: 'success', data: successData(p.payment), message: 'success' });
  await settlement.verifyAndApply(p.payment.reference);
  assert.equal((await rows(p.payment.id, p.ticket.id)).ticket.paymentStatus, 'PAID');
  assert.ok(!t.monnify.verifyCalls.includes(p.payment.reference));
});

// ------------------------------------------------------------------ D: flipped setting, missing keys

test('D: Monnify keys gone, an open Monnify payment stays PENDING with an ERROR, never PAID', async () => {
  const m = await startWith('monnify');
  process.env.PAYMENT_PROVIDER = 'paystack';
  t.monnify.configured = false;
  t.monnify.verifyAnswers.set(m.payment.reference, monnifyAnswer(m.payment.reference, m.payment.amountKobo));
  await agePayment(t, m.payment.id, 120); // far past any window
  const before = t.monnify.verifyCalls.length;
  await settlement.verifyAndApply(m.payment.reference);
  await jobs.sweep();
  const after = await rows(m.payment.id, m.ticket.id);
  assert.equal(after.payment.status, 'PENDING');
  assert.equal(after.ticket.paymentStatus, 'UNPAID');
  assert.equal(t.monnify.verifyCalls.length, before, 'an unconfigured gateway is not called');
  assert.ok(t.logs.some((l) => l.startsWith('ERROR') && l.includes('PROVIDER_NOT_CONFIGURED') && l.includes(m.payment.reference)));
});

test('D: Paystack keys gone, an open Paystack payment stays PENDING with an ERROR, never PAID', async () => {
  const p = await startWith('paystack');
  process.env.PAYMENT_PROVIDER = 'monnify';
  t.paystack.configured = false;
  t.paystack.verifyAnswers.set(p.payment.reference, { kind: 'success', data: successData(p.payment), message: 'success' });
  await agePayment(t, p.payment.id, 120);
  await settlement.verifyAndApply(p.payment.reference);
  await jobs.sweep();
  const after = await rows(p.payment.id, p.ticket.id);
  assert.equal(after.payment.status, 'PENDING');
  assert.equal(after.ticket.paymentStatus, 'UNPAID');
  assert.ok(t.logs.some((l) => l.startsWith('ERROR') && l.includes('PROVIDER_NOT_CONFIGURED') && l.includes(p.payment.reference)));
});

// ------------------------------------------------------------------ B: the 40-minute checkout

test('B: with a 1-minute window, a Monnify payment paid at minute 35 is still settled; Paystack as today', async () => {
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { paymentWindowMinutes: 1 } });
  try {
    const m = await startWith('monnify');
    await clearPending(t, t.users.booth.id);
    const p = await startWith('paystack');
    await clearPending(t, t.users.booth.id);
    // Both started 35 minutes ago and were abandoned at minute 1 (34 minutes ago).
    for (const id of [m.payment.id, p.payment.id]) {
      await t.prisma.$executeRawUnsafe(
        `UPDATE payment SET status = 'ABANDONED', created_at = now() - interval '35 minutes', updated_at = now() - interval '34 minutes' WHERE id = $1::uuid`,
        id,
      );
    }
    t.monnify.verifyAnswers.set(m.payment.reference, monnifyAnswer(m.payment.reference, m.payment.amountKobo));
    t.paystack.verifyAnswers.set(p.payment.reference, { kind: 'success', data: successData(p.payment), message: 'success' });
    const paystackBefore = t.paystack.verifyCalls.length;
    await jobs.sweep();
    assert.equal((await rows(m.payment.id, m.ticket.id)).payment.status, 'SUCCESS', 'Monnify paid at minute 35 is seen');
    assert.equal((await rows(m.payment.id, m.ticket.id)).ticket.paymentStatus, 'PAID');
    assert.equal((await rows(p.payment.id, p.ticket.id)).payment.status, 'ABANDONED', 'Paystack: past its 30-minute late check, as today');
    assert.ok(!t.paystack.verifyCalls.slice(paystackBefore).includes(p.payment.reference));

    // Past minute 45, a Monnify payment is not checked any more either.
    const late = await startWith('monnify');
    await t.prisma.$executeRawUnsafe(
      `UPDATE payment SET status = 'ABANDONED', created_at = now() - interval '46 minutes', updated_at = now() - interval '45 minutes' WHERE id = $1::uuid`,
      late.payment.id,
    );
    const before = t.monnify.verifyCalls.length;
    await jobs.sweep();
    assert.ok(!t.monnify.verifyCalls.slice(before).includes(late.payment.reference));
  } finally {
    await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { paymentWindowMinutes: 10 } });
  }
});

// ------------------------------------------------------------------ E: the public routes

test('E: the return page is the same static page for any reference, and asks for one verify only', async () => {
  const m = await startWith('monnify');
  const get = (q: string) => fetch(`${t.url}/monnify/return${q}`);
  const pages: string[] = [];
  const before = t.monnify.verifyCalls.length;
  for (const q of ['', '?paymentReference=QRP_ffffffffffffffffffffffff&paymentStatus=PAID', '?paymentReference=not-ours', `?paymentReference=${m.payment.reference}&paymentStatus=PAID`]) {
    const res = await get(q);
    assert.equal(res.status, 200, q);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    pages.push(await res.text());
  }
  assert.equal(new Set(pages).size, 1, 'one page for every reference');
  assert.ok(pages[0].includes(RETURN_PAGE_MARKER));
  assert.equal(t.monnify.verifyCalls.length, before + 1, 'only our PENDING payment was verified');
  // The same reference again within the minute: no second verify.
  await get(`?paymentReference=${m.payment.reference}`);
  await get(`?paymentReference=${m.payment.reference}`);
  assert.equal(t.monnify.verifyCalls.length, before + 1, 'a queued verify is not doubled');
  // The redirect's paymentStatus=PAID changed nothing by itself.
  assert.equal((await rows(m.payment.id, m.ticket.id)).ticket.paymentStatus, 'UNPAID');
});

test('E: a non-PENDING or Paystack reference gets the same page and nothing happens', async () => {
  const p = await startWith('paystack');
  const m = await startWith('monnify').catch(async () => {
    await clearPending(t, t.users.booth.id);
    return startWith('monnify');
  });
  await t.prisma.payment.update({ where: { id: m.payment.id }, data: { status: 'ABANDONED' } });
  const before = { m: t.monnify.verifyCalls.length, p: t.paystack.verifyCalls.length };
  for (const ref of [p.payment.reference, m.payment.reference]) {
    const res = await fetch(`${t.url}/monnify/return?paymentReference=${ref}`);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes(RETURN_PAGE_MARKER));
  }
  assert.deepEqual({ m: t.monnify.verifyCalls.length, p: t.paystack.verifyCalls.length }, before);
});

test('E: both public routes are limited per address', async () => {
  for (let i = 0; i < PUBLIC_LIMITS.return; i++) assert.equal((await fetch(`${t.url}/monnify/return`)).status, 200, `return #${i + 1}`);
  const over = await fetch(`${t.url}/monnify/return`);
  assert.equal(over.status, 429);
  assert.ok((await over.text()).includes(RETURN_PAGE_MARKER), 'still the same page');

  const body = event('QRP_ffffffffffffffffffffffff');
  for (let i = 0; i < PUBLIC_LIMITS.webhook; i++) assert.equal((await postMonnify(body, signMonnify(body))).status, 200, `webhook #${i + 1}`);
  assert.equal((await postMonnify(body, signMonnify(body))).status, 429);
});

// ------------------------------------------------------------------ the double-payment guards across providers

test('one pending payment per operator holds across a Paystack and a Monnify payment', async () => {
  await startWith('paystack');
  process.env.PAYMENT_PROVIDER = 'monnify';
  const ticket = await makeTicket(t);
  const res = await startCard(t, t.users.booth.id, { ticketId: ticket.id });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(await t.prisma.payment.count({ where: { ticketId: ticket.id } }), 0);
});

test('the idempotency key replays across a setting change: the same payment, never a second', async () => {
  process.env.PAYMENT_PROVIDER = 'monnify';
  const ticket = await makeTicket(t);
  const key = newKey();
  const first = await startCard(t, t.users.booth.id, { ticketId: ticket.id, idempotencyKey: key });
  process.env.PAYMENT_PROVIDER = 'paystack';
  const again = await startCard(t, t.users.booth.id, { ticketId: ticket.id, idempotencyKey: key });
  assert.equal((again.body as { id: string }).id, (first.body as { id: string }).id);
  assert.equal(await t.prisma.payment.count({ where: { ticketId: ticket.id } }), 1);
});

// ------------------------------------------------------------------ TRANSFER-1: the webhook tests
// Here, not in transfer.lifecycle.test.ts: webhook tests run one at a time in
// this file (beforeEach clears the shared per-address limit). Before the
// server-start tests below: those boot a second app without logging, which
// silences the shared logger for any test after them.

test('TRANSFER-1: the method is never read from a webhook body: a signed webhook saying ACCOUNT_TRANSFER, a verify saying CARD -> CARD', async () => {
  const { ticket, payment } = await startWith('monnify');
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, payment.amountKobo, { paymentMethod: 'CARD' }));
  const body = JSON.stringify({
    eventType: 'SUCCESSFUL_TRANSACTION',
    eventData: { paymentReference: payment.reference, paymentStatus: 'PAID', paymentMethod: 'ACCOUNT_TRANSFER', amountPaid: payment.amountKobo / 100 },
  });
  assert.equal((await postMonnify(body, signMonnify(body))).status, 200);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.status, 'SUCCESS');
  assert.equal(after.payment.method, 'CARD');
  // And a Monnify settle offered as a "webhook" source is refused outright.
  const other = await startWith('monnify');
  const data = monnifyAnswer(other.payment.reference, other.payment.amountKobo, { paymentMethod: 'ACCOUNT_TRANSFER' }).data!;
  assert.equal(await settlement.settleSuccess(other.payment.reference, data, 'webhook', 'MONNIFY'), 'wrong-source');
  assert.equal((await rows(other.payment.id, other.ticket.id)).payment.status, 'PENDING');
});

test('TRANSFER-1: condition 1 of STEP 2: a signed REJECTED_PAYMENT only creates an attention row: status and amount unchanged; nothing on a confirmed payment', async () => {
  const { ticket, payment } = await startWith('monnify');
  const body = (reference: string) =>
    JSON.stringify({
      eventType: 'REJECTED_PAYMENT',
      eventData: {
        paymentReference: reference,
        amount: 100,
        paymentSourceInformation: { amountPaid: 40, bankCode: '50515' },
        paymentRejectionInformation: { rejectionReason: 'UNDER_PAYMENT', expectedAmount: 100 },
      },
    });
  const asked = t.monnify.verifyCalls.length;
  assert.equal((await postMonnify(body(payment.reference), signMonnify(body(payment.reference)))).status, 200);
  const after = await rows(payment.id, ticket.id);
  assert.equal(after.payment.attentionReason, 'REJECTED');
  assert.equal(after.payment.attentionAmountPaidKobo, 4_000);
  assert.equal(after.payment.status, 'PENDING');
  assert.equal(after.payment.amountKobo, payment.amountKobo);
  assert.equal(after.ticket.paymentStatus, 'UNPAID');
  assert.equal(t.monnify.verifyCalls.length, asked, 'a rejection never asks for a settle');

  // An unsigned one is refused and records nothing.
  await clearPending(t, t.users.booth.id);
  const other = await startWith('monnify');
  const unsigned = await postMonnify(body(other.payment.reference), null);
  assert.equal(unsigned.status, 401);
  assert.equal((await rows(other.payment.id, other.ticket.id)).payment.attentionReason, null);

  // On a payment already confirmed: nothing recorded, an ERROR logged.
  t.monnify.verifyAnswers.set(other.payment.reference, monnifyAnswer(other.payment.reference, other.payment.amountKobo, { paymentMethod: 'CARD' }));
  await settlement.verifyAndApply(other.payment.reference);
  assert.equal((await postMonnify(body(other.payment.reference), signMonnify(body(other.payment.reference)))).status, 200);
  const confirmed = await rows(other.payment.id, other.ticket.id);
  assert.equal(confirmed.payment.status, 'SUCCESS');
  assert.equal(confirmed.payment.attentionReason, null);
  assert.ok(t.logs.some((l) => l.includes('MONNIFY_REJECTED') && l.includes(other.payment.reference)));
});

// ------------------------------------------------------------------ logs, and starting the server

test('no Monnify secret, checkout link or ticket token appears in any log line of these flows', async () => {
  assert.ok(t.logs.length > 10);
  const tokens = (await t.prisma.ticket.findMany({ where: { siteId: t.siteId }, select: { token: true } })).map((r) => r.token);
  for (const line of t.logs) {
    assert.ok(!line.includes(MONNIFY_SECRET), 'a log line holds the Monnify secret');
    assert.ok(!line.includes(MONNIFY_CHECKOUT_PREFIX) && !line.includes('sandbox.sdk.monnify.com'), 'a log line holds a checkout link');
    for (const token of tokens) assert.ok(!line.includes(token), 'a log line holds a ticket token');
  }
});

/** Boots; if the server DOES start (the rule is broken), closes it so the run fails instead of hanging. */
async function bootThenClose(): Promise<void> {
  const app = await bootTestApp();
  await app.close();
}

test('an invalid PAYMENT_PROVIDER stops the server from starting', async () => {
  process.env.PAYMENT_PROVIDER = 'flutterwave';
  try {
    await assert.rejects(bootThenClose(), /PAYMENT_PROVIDER must be "paystack" or "monnify"/);
  } finally {
    delete process.env.PAYMENT_PROVIDER;
  }
});

test('a live Monnify key stops the server from starting', async () => {
  const before = process.env.MONNIFY_API_KEY;
  process.env.MONNIFY_API_KEY = 'MK_PROD_FAKE0KEY1';
  try {
    await assert.rejects(bootThenClose(), /LIVE key/);
  } finally {
    if (before === undefined) delete process.env.MONNIFY_API_KEY;
    else process.env.MONNIFY_API_KEY = before;
  }
});

void call;
