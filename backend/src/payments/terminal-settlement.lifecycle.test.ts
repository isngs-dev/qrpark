import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, type TestApp } from '../test-support/app';
import { agePayment, clearPending } from '../test-support/payments';
import { makeTicket, payRaw } from '../test-support/tickets';
import { GatewayRegistry, type CardGateway, type GatewayVerifyResult } from '../gateways/payment-gateway';
import { SettlementService } from './settlement.service';

/**
 * TERM-1 step 1: how a card terminal payment settles, through the real app and
 * database, with a stub in place of its gateway. Only
 * the exact verify answer makes the ticket PAID; an answer we do not
 * understand changes nothing at all.
 */

let t: TestApp;
let settlement: SettlementService;
let registry: GatewayRegistry;
let answers: Map<string, GatewayVerifyResult>;
let asked: string[];
let configured = true;
let realForPayment: GatewayRegistry['forPayment'];

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  settlement = t.app.get(SettlementService);
  registry = t.app.get(GatewayRegistry);
  realForPayment = registry.forPayment.bind(registry);
  const stub: CardGateway = {
    provider: 'PAYSTACK_TERMINAL',
    isConfigured: () => configured,
    initialize: async () => {
      throw new Error('not used');
    },
    verify: async ({ reference }) => {
      asked.push(reference);
      return answers.get(reference) ?? { kind: 'unknown', data: null, message: 'no answer' };
    },
  };
  registry.forPayment = (payment) => (payment.provider === 'PAYSTACK_TERMINAL' ? stub : realForPayment(payment));
});
after(() => t?.close());
beforeEach(async () => {
  answers = new Map();
  asked = [];
  configured = true;
  t.logs.length = 0;
  await clearPending(t, t.users.booth.id);
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { paymentWindowMinutes: 5 } });
});

async function terminalPayment(o: { pushed?: boolean; issuedAt?: string; mode?: string; ticketId?: string } = {}) {
  const ticket = o.ticketId ? await t.prisma.ticket.findUniqueOrThrow({ where: { id: o.ticketId } }) : await makeTicket(t, { issuedAt: o.issuedAt });
  const hex = randomBytes(8).toString('hex');
  const pushed = o.pushed ?? true;
  const payment = await t.prisma.payment.create({
    data: {
      siteId: t.siteId, ticketId: ticket.id, amountKobo: ticket.feeKobo, method: 'TERMINAL', provider: 'PAYSTACK_TERMINAL',
      reference: `QRP_${hex}`, idempotencyKey: hex + hex, operatorId: t.users.booth.id, gateId: t.boothGateId, deviceRef: 'test-booth-device',
      terminalId: `T${hex}`, terminalMode: o.mode ?? 'test', gatewayReference: `PRQ_${hex}`, terminalRequestId: '7001', terminalOfflineRef: `OFF${hex}`,
      terminalPushedAt: pushed ? new Date() : null,
    },
  });
  return { ticket, payment };
}
type Row = Awaited<ReturnType<typeof terminalPayment>>['payment'];

const data = (p: Row, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 7001, request_code: p.gatewayReference, offline_reference: p.terminalOfflineRef, domain: 'test', status: 'success', paid: true,
  amount: p.amountKobo, pending_amount: 0, currency: 'NGN', customer: { email: 'someone@example.com' }, ...over,
});
const waiting = (p: Row, over: Record<string, unknown> = {}) => data(p, { status: 'pending', paid: false, pending_amount: p.amountKobo, ...over });
/** The gateway's own summary word is 'success' on purpose: settlement must judge the answer, not the word. */
const says = (p: Row, body: Record<string, unknown> | null) => answers.set(p.reference, { kind: 'success', data: body, message: '' });
const now = async (p: Row) => {
  const payment = await t.prisma.payment.findUniqueOrThrow({ where: { id: p.id } });
  const ticket = await t.prisma.ticket.findUniqueOrThrow({ where: { id: p.ticketId! } });
  return { status: payment.status, ticket: ticket.paymentStatus, attention: payment.attentionReason, payment, row: ticket };
};
const logged = (text: string) => t.logs.some((l) => l.includes(text));

test('S1 the exact verify answer: SUCCESS, method TERMINAL, ticket PAID by it; only listed fields stored', async () => {
  const { payment } = await terminalPayment();
  says(payment, data(payment));
  await settlement.verifyAndApply(payment.reference);
  const after = await now(payment);
  assert.deepEqual([after.status, after.payment.method, after.ticket, after.row.paidPaymentId], ['SUCCESS', 'TERMINAL', 'PAID', payment.id]);
  const event = after.payment.gatewayEvent as Record<string, unknown>;
  assert.equal(event.qrpark_confirmed_by, 'verify');
  assert.ok(!('customer' in event) && !('offline_reference' in event));
  assert.ok(!t.logs.some((l) => l.includes(payment.terminalOfflineRef!)), 'the offline reference is never logged');
});

test('S2 an answer we do not understand changes nothing, even long past the window', async () => {
  const odd: Array<(p: Row) => Record<string, unknown> | null> = [
    () => null, () => ({}), (p) => data(p, { request_code: 'PRQ_other' }), (p) => data(p, { domain: 'live' }), (p) => data(p, { offline_reference: 'x' }),
    (p) => data(p, { paid: 'true' }), (p) => data(p, { amount: String(p.amountKobo) }), (p) => waiting(p, { status: 'success' }),
    (p) => waiting(p, { status: 'declined' }), (p) => waiting(p, { status: 'cancelled' }), (p) => data(p, { status: 'pending' }),
  ];
  for (const make of odd) {
    const { payment } = await terminalPayment();
    await agePayment(t, payment.id, 600);
    const body = make(payment);
    says(payment, body);
    const before = (await now(payment)).payment;
    await settlement.verifyAndApply(payment.reference);
    const after = await now(payment);
    assert.deepEqual(after.payment, before, JSON.stringify(body));
    assert.equal(after.ticket, 'UNPAID');
    assert.ok(logged(`TERMINAL_UNKNOWN for ${payment.reference}`));
    await clearPending(t, t.users.booth.id);
  }
});

test('S3 part, over and wrong-currency money: attention list, never PAID; the payment ends at the window', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ amount: 49_999 }, 'PART_PAYMENT'], [{ amount: 50_001 }, 'OVER_PAYMENT'], [{ currency: 'USD' }, 'AMOUNT_MISMATCH'],
    [{ paid: false, status: 'pending', pending_amount: 10_000 }, 'PART_PAYMENT'],
  ];
  for (const [over, reason] of cases) {
    const { payment } = await terminalPayment();
    says(payment, data(payment, over));
    await settlement.verifyAndApply(payment.reference);
    let after = await now(payment);
    assert.deepEqual([after.status, after.ticket, after.attention], ['PENDING', 'UNPAID', reason]);
    await agePayment(t, payment.id, 6);
    await settlement.verifyAndApply(payment.reference);
    after = await now(payment);
    assert.deepEqual([after.status, after.ticket, after.attention], ['ABANDONED', 'UNPAID', reason]);
    // A marked payment is never settled, even if Paystack later says it is exact.
    says(payment, data(payment));
    await settlement.verifyEnded(payment.reference);
    assert.equal((await now(payment)).ticket, 'UNPAID');
  }
});

test('S4 pending waits inside the window and is ABANDONED after it; failed is FAILED', async () => {
  const a = (await terminalPayment()).payment;
  says(a, waiting(a));
  await settlement.verifyAndApply(a.reference);
  assert.equal((await now(a)).status, 'PENDING');
  await agePayment(t, a.id, 6);
  await settlement.verifyAndApply(a.reference);
  assert.equal((await now(a)).status, 'ABANDONED');
  const b = (await terminalPayment()).payment;
  says(b, waiting(b, { status: 'failed' }));
  await settlement.verifyAndApply(b.reference);
  assert.deepEqual([(await now(b)).status, (await now(b)).ticket], ['FAILED', 'UNPAID']);
});

test('S5 never pushed: ABANDONED at the window without asking Paystack; before it, nothing', async () => {
  const { payment } = await terminalPayment({ pushed: false });
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await now(payment)).status, 'PENDING');
  await agePayment(t, payment.id, 6);
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await now(payment)).status, 'ABANDONED');
  assert.deepEqual(asked, []);
});

/** Ends a payment [hours] ago. updated_at is written by hand, on the database clock. */
async function ended(p: Row, status: string, hours: number) {
  await t.prisma.$executeRawUnsafe(
    `UPDATE payment SET status = '${status}', created_at = now() - make_interval(hours => ${hours}), updated_at = now() - make_interval(hours => ${hours}) WHERE id = '${p.id}'::uuid`,
  );
}

test('S6 paid after it ended: still taken for 24 hours (LATE_SUCCESS), not asked after that', async () => {
  for (const status of ['ABANDONED', 'FAILED']) {
    const { payment } = await terminalPayment();
    await ended(payment, status, 23);
    says(payment, data(payment));
    await settlement.verifyEnded(payment.reference);
    assert.deepEqual([(await now(payment)).status, (await now(payment)).ticket], ['SUCCESS', 'PAID'], status);
    assert.ok(logged(`LATE_SUCCESS for ${payment.reference} via verify: E-Parking Solution Paystack`));
  }
  const { payment } = await terminalPayment();
  await ended(payment, 'ABANDONED', 25);
  says(payment, data(payment));
  asked = [];
  await settlement.verifyEnded(payment.reference);
  assert.deepEqual([(await now(payment)).status, asked.length], ['ABANDONED', 0]);
});

test('S7 paid on the terminal after cash was taken: DUPLICATE, the ticket stays with the cash, and the right dashboard is named', async () => {
  const { ticket, payment } = await terminalPayment();
  await ended(payment, 'ABANDONED', 1);
  const cash = await payRaw(t, ticket, 'CASH');
  says(payment, data(payment));
  await settlement.verifyEnded(payment.reference);
  const after = await now(payment);
  assert.deepEqual([after.status, after.ticket], ['DUPLICATE', 'PAID']);
  assert.notEqual(after.row.paidPaymentId, payment.id);
  assert.ok(cash);
  assert.ok(logged('refund it in the E-Parking Solution Paystack dashboard'));
});

test('S8 paid after the ticket expired: recorded, and the ticket stays expired', async () => {
  const { payment } = await terminalPayment({ issuedAt: '2026-11-01T10:00:00Z' });
  says(payment, data(payment));
  await settlement.verifyAndApply(payment.reference);
  const after = await now(payment);
  assert.equal(after.status, 'SUCCESS');
  assert.ok(after.row.validUntil < new Date());
  assert.ok(logged(`LATE_SUCCESS_EXPIRED for ${payment.reference}`));
});

test('S9 only verify settles: a webhook body, or an answer from the other Paystack business, does nothing', async () => {
  const { payment } = await terminalPayment();
  assert.equal(await settlement.settleSuccess(payment.reference, data(payment), 'webhook', 'PAYSTACK_TERMINAL'), 'wrong-source');
  assert.equal(await settlement.settleSuccess(payment.reference, data(payment), 'verify', 'PAYSTACK'), 'wrong-provider');
  assert.deepEqual([(await now(payment)).status, (await now(payment)).ticket], ['PENDING', 'UNPAID']);
});

test('S10 without its own gateway a terminal payment stays as it is, and the checkout Paystack is never asked', async () => {
  const { payment } = await terminalPayment();
  await agePayment(t, payment.id, 600);
  configured = false;
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await now(payment)).status, 'PENDING');
  assert.ok(logged(`PROVIDER_NOT_CONFIGURED for ${payment.reference}`));
  // The app's own terminal gateway, with no key: not configured, and it answers nothing.
  t.terminal.configured = false;
  const real = realForPayment(payment);
  assert.equal(real.provider, 'PAYSTACK_TERMINAL');
  assert.equal(real.isConfigured(), false);
  const calls = t.paystack.verifyCalls.length;
  assert.equal((await real.verify(payment)).kind, 'unknown');
  assert.equal(t.paystack.verifyCalls.length, calls);
  // Configured, but the payment was made in the other mode: never asked with this mode's key.
  t.terminal.configured = true;
  assert.equal(realForPayment(payment).isConfigured(), true);
  t.terminal.mode = 'live';
  assert.equal(realForPayment(payment).isConfigured(), false);
  t.terminal.reset();
});

test('S11 five checks at the same moment: one SUCCESS, one PAID ticket', async () => {
  const { payment } = await terminalPayment();
  says(payment, data(payment));
  await Promise.all(Array.from({ length: 5 }, () => settlement.verifyAndApply(payment.reference)));
  assert.deepEqual([(await now(payment)).status, (await now(payment)).ticket], ['SUCCESS', 'PAID']);
  assert.equal(t.logs.filter((l) => l.includes(`Payment ${payment.reference} SUCCESS`)).length, 1);
});
