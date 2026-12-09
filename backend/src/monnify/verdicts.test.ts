import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MONNIFY_LIVE_BASE,
  MONNIFY_SANDBOX_BASE,
  assertNotLiveMonnifyKey,
  assertSandboxBase,
  initEchoMatches,
  isSandboxCheckoutUrl,
  monnifyKind,
  monnifyPaid,
  monnifyStorable,
  monnifyAttention,
  monnifyConfirmedMethod,
  sameMethodSet,
  ATTENTION_TEXT,
} from './verdicts';

/** PAY-2: the pure Monnify rules. Values are invented; no real key appears. */

const payment = { reference: 'QRP_0123456789abcdef01234567', amountKobo: 150_000 };
const paid = (over: Record<string, unknown> = {}) => ({
  paymentStatus: 'PAID',
  paymentReference: payment.reference,
  amountPaid: '1500.00',
  totalPayable: '1500.00',
  currency: 'NGN',
  ...over,
});

test('PAID with our reference, our exact amount and NGN is the only paid answer (control)', () => {
  assert.equal(monnifyPaid(payment, paid()), true);
  assert.equal(monnifyPaid(payment, paid({ amountPaid: 1500 })), true);
});

test('an amount below or above ours is never PAID', () => {
  for (const amountPaid of ['1499.99', '1500.01', '0.00', '15000.00', '150000', 1499.99, '1500.001', null]) {
    assert.equal(monnifyPaid(payment, paid({ amountPaid })), false, String(amountPaid));
  }
});

test('PENDING, FAILED, REVERSED, EXPIRED, PARTIALLY_PAID, OVERPAID and unknown statuses are never PAID', () => {
  for (const paymentStatus of ['PENDING', 'FAILED', 'REVERSED', 'EXPIRED', 'PARTIALLY_PAID', 'OVERPAID', 'paid', 'SUCCESS', '', undefined]) {
    assert.equal(monnifyPaid(payment, paid({ paymentStatus })), false, String(paymentStatus));
  }
});

test('a mismatched reference or currency is never PAID', () => {
  for (const over of [{ paymentReference: 'QRP_ffffffffffffffffffffffff' }, { paymentReference: undefined }, { currency: 'USD' }, { currency: undefined }]) {
    assert.equal(monnifyPaid(payment, paid(over)), false, JSON.stringify(over));
  }
});

test('how a verified status moves a payment: only PAID can lead to success', () => {
  assert.equal(monnifyKind('PAID'), 'success');
  assert.equal(monnifyKind('FAILED'), 'failed');
  assert.equal(monnifyKind('EXPIRED'), 'abandoned');
  for (const s of ['PENDING', 'PARTIALLY_PAID', 'OVERPAID', 'REVERSED', 'CANCELLED', 'whatever', undefined]) {
    assert.equal(monnifyKind(s), 'pending', String(s));
  }
});

test('the live base URL is refused, and anything that is not the sandbox', () => {
  assert.doesNotThrow(() => assertSandboxBase(MONNIFY_SANDBOX_BASE));
  assert.throws(() => assertSandboxBase(MONNIFY_LIVE_BASE), /LIVE base URL is refused/);
  for (const other of ['http://sandbox.monnify.com', 'https://sandbox.monnify.com/', 'https://evil.example']) {
    assert.throws(() => assertSandboxBase(other), /Only the Monnify sandbox/, other);
  }
});

test('a live or non-sandbox API key is refused; a sandbox key or none passes', () => {
  assert.doesNotThrow(() => assertNotLiveMonnifyKey('MK_TEST_FAKE0KEY1'));
  assert.doesNotThrow(() => assertNotLiveMonnifyKey(undefined));
  assert.doesNotThrow(() => assertNotLiveMonnifyKey(''));
  assert.throws(() => assertNotLiveMonnifyKey('MK_PROD_FAKE0KEY1'), /LIVE key/);
  for (const other of ['mk_test_fake', 'MK_TEST_', 'FAKEKEY', 'MK_LIVE_X']) {
    assert.throws(() => assertNotLiveMonnifyKey(other), /not a sandbox key/, other);
  }
});

test('the checkout link must be on the sandbox checkout host, read from the raw string', () => {
  for (const ok of [
    'https://sandbox.sdk.monnify.com/checkout/MNFY|20190915200044|000090',
    'https://SANDBOX.SDK.MONNIFY.COM/checkout/MNFY|1|2',
    'https://sandbox.sdk.monnify.com:443/checkout/x',
  ]) assert.equal(isSandboxCheckoutUrl(ok), true, ok);
  for (const bad of [
    'https://sandbox.sdk.monnify.com.evil.com/checkout/x',
    'https://evil.com/sandbox.sdk.monnify.com/x',
    'https://user@sandbox.sdk.monnify.com/x',
    'https://sandbox.sdk.monnify.com@evil.com/x',
    'https://sandbox.sdk.monnify.com:8443/x',
    'http://sandbox.sdk.monnify.com/x',
    'https://sdk.monnify.com/checkout/x',
    'https://sandbox.sdk.monnify.com\\@evil.com/x',
    'https://sandbox.sdk.monnify.com /x',
    ' https://sandbox.sdk.monnify.com/x',
    'javascript:alert(1)',
    '',
    null,
  ]) assert.equal(isSandboxCheckoutUrl(bad), false, String(bad));
});

test('init must echo our reference, a sandbox apiKey and a sandbox checkout, or nothing opens', () => {
  const good = {
    paymentReference: payment.reference,
    apiKey: 'MK_TEST_FAKE0KEY1',
    checkoutUrl: 'https://sandbox.sdk.monnify.com/checkout/MNFY|1|2',
    enabledPaymentMethod: ['CARD', 'ACCOUNT_TRANSFER'],
  };
  assert.equal(initEchoMatches(payment.reference, good), true);
  assert.equal(initEchoMatches(payment.reference, { ...good, paymentReference: 'QRP_other' }), false);
  assert.equal(initEchoMatches(payment.reference, { ...good, apiKey: 'MK_PROD_FAKE0KEY1' }), false);
  assert.equal(initEchoMatches(payment.reference, { ...good, checkoutUrl: 'https://checkout.monnify.evil/x' }), false);
  assert.equal(initEchoMatches(payment.reference, undefined), false);
});

test('only the allow-listed fields of an answer are stored: never card details', () => {
  const kept = monnifyStorable({ ...paid(), cardDetails: { maskedPan: '411111******1111' }, customer: { email: 'x' }, transactionReference: 'MNFY|1' });
  assert.deepEqual(Object.keys(kept).sort(), ['amountPaid', 'currency', 'paymentReference', 'paymentStatus', 'totalPayable', 'transactionReference']);
});

// ---------------------------------------------------------------- TRANSFER-1

test('TRANSFER-1: the echoed methods are compared as a set, any order, nothing added, missing or repeated', () => {
  const sent = ['CARD', 'ACCOUNT_TRANSFER'];
  assert.equal(sameMethodSet(['CARD', 'ACCOUNT_TRANSFER'], sent), true);
  assert.equal(sameMethodSet(['ACCOUNT_TRANSFER', 'CARD'], sent), true);
  for (const bad of [['CARD'], ['ACCOUNT_TRANSFER'], ['CARD', 'ACCOUNT_TRANSFER', 'USSD'], ['CARD', 'CARD'], ['CARD', 'USSD'], [], 'CARD,ACCOUNT_TRANSFER', null, undefined, [1, 2]]) {
    assert.equal(sameMethodSet(bad, sent), false, JSON.stringify(bad));
  }
});

test('TRANSFER-1: the method comes from Monnify paymentMethod: CARD and ACCOUNT_TRANSFER only, for an ONLINE payment', () => {
  assert.equal(monnifyConfirmedMethod('ONLINE', { paymentMethod: 'CARD' }), 'CARD');
  assert.equal(monnifyConfirmedMethod('ONLINE', { paymentMethod: 'ACCOUNT_TRANSFER' }), 'TRANSFER');
  for (const paymentMethod of ['USSD', 'PHONE_NUMBER', 'CASH', 'DIRECT_DEBIT', 'card', 'TRANSFER', '', null, undefined, 7, ['CARD'], 'constructor', '__proto__']) {
    assert.equal(monnifyConfirmedMethod('ONLINE', { paymentMethod }), null, String(paymentMethod));
  }
  // A Monnify payment started before TRANSFER-1 as CARD was offered card only.
  assert.equal(monnifyConfirmedMethod('CARD', { paymentMethod: 'CARD' }), 'CARD');
  assert.equal(monnifyConfirmedMethod('CARD', { paymentMethod: 'ACCOUNT_TRANSFER' }), null);
});

test('TRANSFER-1: money not ours to accept is flagged for attention; a clean PAID or no money is not', () => {
  const online = { ...payment, method: 'ONLINE' as const };
  const ok = paid({ paymentMethod: 'ACCOUNT_TRANSFER' });
  assert.equal(monnifyAttention(online, ok), null, 'clean PAID by transfer');
  assert.equal(monnifyAttention(online, { ...ok, paymentMethod: 'CARD' }), null, 'clean PAID by card');
  assert.equal(monnifyAttention(online, paid({ paymentStatus: 'PENDING', amountPaid: '0.00' })), null, 'nothing received');
  assert.equal(monnifyAttention(online, paid({ paymentStatus: 'EXPIRED', amountPaid: '0.00' })), null, 'expired unpaid');

  const cases: Array<[Record<string, unknown>, string, number | null]> = [
    [paid({ paymentStatus: 'PARTIALLY_PAID', amountPaid: '1000.00' }), 'PART_PAYMENT', 100_000],
    [paid({ paymentStatus: 'OVERPAID', amountPaid: '2000.00' }), 'OVER_PAYMENT', 200_000],
    [paid({ paymentStatus: 'REVERSED' }), 'REVERSED', 150_000],
    [paid({ amountPaid: '1499.99' }), 'PART_PAYMENT', 149_999],
    [paid({ amountPaid: '1500.01' }), 'OVER_PAYMENT', 150_001],
    [paid({ currency: 'USD', paymentMethod: 'CARD' }), 'AMOUNT_MISMATCH', 150_000],
    [paid({ amountPaid: 'abc' }), 'AMOUNT_MISMATCH', null],
    [paid({ paymentMethod: 'USSD' }), 'UNEXPECTED_METHOD', 150_000],
    [paid({ paymentMethod: undefined }), 'UNEXPECTED_METHOD', 150_000],
    [paid({ paymentStatus: 'PENDING', amountPaid: '500.00' }), 'PART_PAYMENT', 50_000],
    [paid({ paymentStatus: 'EXPIRED', amountPaid: '500.00' }), 'PART_PAYMENT', 50_000],
  ];
  for (const [answer, reason, amountPaidKobo] of cases) {
    assert.deepEqual(monnifyAttention(online, answer), { reason, amountPaidKobo }, JSON.stringify(answer));
  }
});

test('TRANSFER-1 (condition 2): the UNEXPECTED_METHOD text is exactly the one decided', () => {
  assert.equal(
    ATTENTION_TEXT.UNEXPECTED_METHOD,
    'Monnify reports money received by a method we did not offer; confirm with Monnify, then settle or refund by hand.',
  );
});
