import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAYSTACK_MIN_KOBO, PAYSTACK_PASS_CHANNELS, paystackPassAttention, paystackPassMethod, paystackPassPaid } from './pass-verdicts';
import { deskPayAvailability, gatewayMinKobo } from '../passes/pass-links';

/** PASS-2c: Paystack's answer for a PASS payment, judged (pure). */

const payment = { reference: 'QRP_0123456789abcdef01234567', amountKobo: 1_500_000 };
const ok = { status: 'success', reference: payment.reference, amount: 1_500_000, currency: 'NGN', channel: 'card' };

test('V1 PAID only on success, our reference, our exact kobo, NGN, and requested_amount (when sent) our kobo', () => {
  assert.equal(paystackPassPaid(payment, ok), true);
  assert.equal(paystackPassPaid(payment, { ...ok, requested_amount: 1_500_000 }), true);
  assert.equal(paystackPassPaid(payment, { ...ok, requested_amount: null }), true);
  for (const [name, over] of [
    ['status', { status: 'ongoing' }],
    ['reference', { reference: 'QRP_ffffffffffffffffffffffff' }],
    ['amount less', { amount: 1_499_999 }],
    ['amount more', { amount: 1_500_001 }],
    ['amount as text', { amount: '1500000' }],
    ['amount fractional', { amount: 1_500_000.5 }],
    ['currency', { currency: 'USD' }],
    ['fee passed to the customer', { amount: 1_523_000, requested_amount: 1_500_000 }],
    ['requested differs', { requested_amount: 1_400_000 }],
  ] as const) {
    assert.equal(paystackPassPaid(payment, { ...ok, ...over }), false, name);
  }
});

test('V2 the method from Paystack\'s channel: card -> CARD, bank_transfer -> TRANSFER, anything else -> null', () => {
  assert.equal(paystackPassMethod({ channel: 'card' }), 'CARD');
  assert.equal(paystackPassMethod({ channel: 'bank_transfer' }), 'TRANSFER');
  for (const c of ['bank', 'ussd', 'qr', 'mobile_money', 'eft', 'apple_pay', 'CARD', '', undefined]) assert.equal(paystackPassMethod({ channel: c }), null, String(c));
  assert.deepEqual([...PAYSTACK_PASS_CHANNELS], ['card', 'bank_transfer']);
});

test('V3 attention: money that is not ours to accept is flagged; a clean success or no money is not', () => {
  assert.equal(paystackPassAttention(payment, ok), null);
  assert.equal(paystackPassAttention(payment, { ...ok, status: 'abandoned' }), null);
  assert.deepEqual(paystackPassAttention(payment, { ...ok, amount: 1_000 }), { reason: 'PART_PAYMENT', amountPaidKobo: 1_000 });
  assert.deepEqual(paystackPassAttention(payment, { ...ok, amount: 1_523_000, requested_amount: 1_500_000 }), { reason: 'OVER_PAYMENT', amountPaidKobo: 1_523_000 });
  assert.deepEqual(paystackPassAttention(payment, { ...ok, currency: 'USD' }), { reason: 'AMOUNT_MISMATCH', amountPaidKobo: 1_500_000 });
  assert.deepEqual(paystackPassAttention(payment, { ...ok, channel: 'ussd' }), { reason: 'UNEXPECTED_METHOD', amountPaidKobo: 1_500_000 });
  assert.deepEqual(paystackPassAttention(payment, { ...ok, status: 'reversed' }), { reason: 'REVERSED', amountPaidKobo: 1_500_000 });
});

test('V4 minimums: Paystack ₦50 (its API reference), Monnify ₦20; the desk offers pay-now only when keys, PASS_PAY_URL and the amount allow, with the reason', () => {
  assert.equal(PAYSTACK_MIN_KOBO, 5_000);
  assert.equal(gatewayMinKobo('PAYSTACK'), 5_000);
  assert.equal(gatewayMinKobo('MONNIFY'), 2_000);
  const url = 'https://api.example.test/pay';
  assert.deepEqual(deskPayAvailability({ provider: 'PAYSTACK', configured: true }, url, 5_000), { available: true, provider: 'PAYSTACK', reason: null });
  assert.match(deskPayAvailability({ provider: 'PAYSTACK', configured: true }, url, 4_999).reason!, /Paystack takes at least ₦50/);
  assert.match(deskPayAvailability({ provider: 'PAYSTACK', configured: false }, url, 5_000).reason!, /the Paystack keys are missing/);
  assert.match(deskPayAvailability({ provider: 'MONNIFY', configured: false }, url, 5_000).reason!, /the Monnify keys are missing/);
  assert.match(deskPayAvailability({ provider: 'PAYSTACK', configured: true }, null, 5_000).reason!, /PASS_PAY_URL/);
  assert.equal(deskPayAvailability({ provider: 'MONNIFY', configured: true }, url, 2_000).available, true);
});
