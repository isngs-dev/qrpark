import { test } from 'node:test';
import assert from 'node:assert/strict';
import { terminalAttention, terminalKind, terminalPaid, terminalStorable } from './terminal-verdicts';

/** TERM-1: what Paystack's verify answer for a terminal payment may do. Each PAID field wrong, one at a time. */

const row = { amountKobo: 50_000, gatewayReference: 'PRQ_ours', terminalRequestId: '7001', terminalOfflineRef: 'OFF1', terminalMode: 'test' };
const paid = (over: Record<string, unknown> = {}) => ({
  id: 7001, request_code: 'PRQ_ours', offline_reference: 'OFF1', domain: 'test',
  status: 'success', paid: true, amount: 50_000, pending_amount: 0, currency: 'NGN', ...over,
});
const waiting = (over: Record<string, unknown> = {}) => paid({ status: 'pending', paid: false, pending_amount: 50_000, ...over });

test('V1 the exact answer is PAID, with or without the optional fields', () => {
  for (const a of [paid(), paid({ pending_amount: undefined }), paid({ pending_amount: null }), paid({ amount_paid: 50_000 }), paid({ id: '7001' })]) {
    assert.equal(terminalPaid(row, a), true, JSON.stringify(a));
    assert.equal(terminalKind(row, a), 'success');
    assert.equal(terminalAttention(row, a), null);
  }
});

test('V2 any field wrong, missing or of the wrong type is never PAID', () => {
  const wrong: Array<Record<string, unknown>> = [
    { id: 7002 }, { id: undefined }, { request_code: 'PRQ_other' }, { request_code: undefined },
    { offline_reference: 'OFF2' }, { offline_reference: undefined }, { domain: 'live' }, { domain: undefined },
    { paid: false }, { paid: 'true' }, { paid: 1 }, { paid: undefined },
    { status: 'pending' }, { status: 'Success' }, { status: undefined },
    { amount: 49_999 }, { amount: 50_001 }, { amount: '50000' }, { amount: 50_000.5 }, { amount: undefined },
    { currency: 'USD' }, { currency: 'ngn' }, { currency: undefined },
    { pending_amount: 1 }, { pending_amount: '0' }, { amount_paid: 49_999 }, { amount_paid: '50000' },
  ];
  for (const over of wrong) assert.equal(terminalPaid(row, paid(over)), false, JSON.stringify(over));
  assert.equal(terminalPaid(row, {}), false);
  for (const gap of ['gatewayReference', 'terminalRequestId', 'terminalOfflineRef', 'terminalMode']) {
    assert.equal(terminalPaid({ ...row, [gap]: null }, paid({ request_code: null, id: null, offline_reference: null, domain: null })), false, gap);
    assert.equal(terminalPaid({ ...row, [gap]: null }, paid()), false, gap);
  }
});

test('V3 an answer we do not recognise is unknown: it neither pays, ends nor marks a payment', () => {
  const odd: Array<Record<string, unknown>> = [
    {}, paid({ request_code: 'PRQ_other' }), paid({ domain: 'live' }), paid({ id: 1 }), paid({ offline_reference: 'x' }),
    paid({ status: 'pending' }), paid({ paid: false }), paid({ amount: '50000' }), paid({ amount: undefined }), paid({ paid: 'true' }),
    paid({ pending_amount: 'none' }), waiting({ status: 'declined' }), waiting({ status: 'cancelled' }), waiting({ status: 'draft' }), waiting({ status: '' }),
    waiting({ status: undefined }), waiting({ paid: null }), waiting({ domain: 'live', status: 'failed' }),
  ];
  for (const a of odd) {
    assert.equal(terminalKind(row, a), 'unknown', JSON.stringify(a));
    assert.equal(terminalAttention(row, a), null, JSON.stringify(a));
  }
});

test('V4 pending waits; failed is failed; neither is money', () => {
  assert.equal(terminalKind(row, waiting()), 'pending');
  assert.equal(terminalAttention(row, waiting()), null);
  assert.equal(terminalAttention(row, waiting({ pending_amount: undefined })), null);
  assert.equal(terminalKind(row, waiting({ status: 'failed' })), 'failed');
  assert.equal(terminalAttention(row, waiting({ status: 'failed' })), null);
});

test('V5 money that is not exactly ours goes to the attention list with what was paid', () => {
  const cases: Array<[Record<string, unknown>, string, number | null]> = [
    [paid({ amount: 49_999 }), 'PART_PAYMENT', 49_999],
    [paid({ amount: 50_001 }), 'OVER_PAYMENT', 50_001],
    [paid({ currency: 'USD' }), 'AMOUNT_MISMATCH', null],
    [paid({ pending_amount: 10_000 }), 'PART_PAYMENT', 40_000],
    [paid({ amount_paid: 60_000 }), 'OVER_PAYMENT', 60_000],
    [waiting({ pending_amount: 20_000 }), 'PART_PAYMENT', 30_000],
    [waiting({ amount_paid: 100 }), 'PART_PAYMENT', 100],
  ];
  for (const [a, reason, amountPaidKobo] of cases) {
    assert.equal(terminalPaid(row, a), false);
    assert.deepEqual(terminalAttention(row, a), { reason, amountPaidKobo }, JSON.stringify(a));
  }
});

test('V6 only listed fields are stored: never the offline reference, the customer or a card', () => {
  const kept = terminalStorable({ ...paid(), customer: { email: 'x' }, authorization: { bin: '1' }, metadata: {}, qrpark_confirmed_by: 'verify' });
  assert.deepEqual(Object.keys(kept).sort(), ['amount', 'currency', 'domain', 'id', 'paid', 'pending_amount', 'request_code', 'status']);
});
