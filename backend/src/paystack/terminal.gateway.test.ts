import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Logger, type LoggerService } from '@nestjs/common';
import { HttpPaystackTerminalGateway, type VerifiablePayment } from './terminal.gateway';
import { terminalRequestOf } from './terminal-verdicts';

/**
 * TERM-1: the real terminal gateway against a FAKE Paystack (global fetch
 * replaced): no network, an invented key. What is sent, and how every kind of
 * answer is read.
 */

const KEY = `rk_test_${randomBytes(12).toString('hex')}`;
const OFFLINE = `46${randomBytes(6).toString('hex')}`;
const realFetch = globalThis.fetch;
const logs: string[] = [];
interface Seen { url: string; method: string; auth: string; sent: any; redirect: unknown; timed: boolean }
let seen: Seen[] = [];
let answer: () => Response | Promise<Response>;
const gateway = new HttpPaystackTerminalGateway();

before(() => {
  process.env.PAYSTACK_TERMINAL_KEY = KEY;
  delete process.env.PAYSTACK_TERMINAL_MODE;
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push({ url: String(url), method: init.method, auth: init.headers.Authorization, sent: init.body ? JSON.parse(init.body) : null, redirect: init.redirect, timed: !!init.signal });
    return answer();
  }) as typeof fetch;
  const keep = (...a: unknown[]) => void logs.push(a.map(String).join(' '));
  Logger.overrideLogger({ log: keep, warn: keep, error: keep } as LoggerService);
});
after(() => {
  globalThis.fetch = realFetch;
  delete process.env.PAYSTACK_TERMINAL_KEY;
  Logger.overrideLogger(false);
});
beforeEach(() => {
  seen = [];
});

const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const ok = (data: unknown) => () => json(200, { status: true, message: 'ok', data });
const made = { id: 7001, request_code: 'PRQ_abc123', offline_reference: OFFLINE, amount: 50_000, currency: 'NGN', domain: 'test', status: 'pending', paid: false, pending_amount: 50_000 };
const payment: VerifiablePayment = { reference: 'QRP_0123', provider: 'PAYSTACK_TERMINAL', amountKobo: 50_000, gatewayReference: 'PRQ_abc123', terminalRequestId: '7001', terminalOfflineRef: OFFLINE, terminalMode: 'test' };

/** Every way a call can go wrong without a clear, well-formed "no". */
const SILENCE: Array<[string, () => Response | Promise<Response>]> = [
  ['no network', () => Promise.reject(new TypeError('fetch failed'))],
  ['time out', () => Promise.reject(Object.assign(new Error('slow'), { name: 'TimeoutError' }))],
  ['500', () => json(500, { status: false })], ['503 page', () => new Response('<html>', { status: 503 })], ['408', () => json(408, { status: false })],
  ['200 not JSON', () => new Response('hello', { status: 200 })], ['200 null', () => json(200, null)], ['200 without data', () => json(200, { status: true })],
  ['200 status text', () => json(200, { status: 'true', data: made })], ['200 list', () => json(200, { status: true, data: [made] })], ['403 page', () => new Response('denied', { status: 403 })],
];
const REFUSED: Array<[string, () => Response]> = [400, 401, 403, 404, 422, 429].map((s) => [String(s), () => json(s, { status: false, message: 'no' })]);

test('G1 the request: our kobo, NGN, no notification to anyone, the restricted key, to Paystack only', async () => {
  answer = ok(made);
  const r = await gateway.createRequest({ reference: 'QRP_0123', amountKobo: 50_000, customerCode: 'CUS_abc' });
  assert.equal(r.outcome, 'accepted');
  assert.deepEqual(seen, [{
    url: 'https://api.paystack.co/paymentrequest', method: 'POST', auth: `Bearer ${KEY}`, redirect: 'error', timed: true,
    sent: { customer: 'CUS_abc', amount: 50_000, currency: 'NGN', description: 'Parking ticket', send_notification: false, metadata: { reference: 'QRP_0123' } },
  }]);
});

test('G2 the push: invoice, process, the numeric request id and the offline reference', async () => {
  answer = ok({ id: 'ev1' });
  const r = await gateway.push('T_9', { requestId: '7001', offlineRef: OFFLINE, reference: 'QRP_0123' });
  assert.deepEqual([r.outcome, r.data?.id], ['accepted', 'ev1']);
  assert.equal(seen[0].url, 'https://api.paystack.co/terminal/T_9/event');
  assert.deepEqual(seen[0].sent, { type: 'invoice', action: 'process', data: { id: 7001, reference: OFFLINE } });
});

test('G3 create and push: a clear 4xx is refused; everything else unclear is UNKNOWN, never refused', async () => {
  const calls = [
    () => gateway.createRequest({ reference: 'QRP_0123', amountKobo: 50_000, customerCode: 'CUS_abc' }),
    () => gateway.push('T_9', { requestId: '7001', offlineRef: OFFLINE, reference: 'QRP_0123' }),
  ];
  for (const call of calls) {
    for (const [name, a] of REFUSED) { answer = a; assert.deepEqual(await call(), { outcome: 'refused', data: null }, name); }
    for (const [name, a] of SILENCE) { answer = a; assert.deepEqual(await call(), { outcome: 'unknown', data: null }, name); }
  }
});

test('G4 verify: asked by our request code; a refused key, a 404 or no answer is UNKNOWN, never "not paid"', async () => {
  answer = ok({ ...made, status: 'success', paid: true, pending_amount: 0 });
  assert.equal((await gateway.verify(payment)).kind, 'success');
  assert.equal(seen[0].url, 'https://api.paystack.co/paymentrequest/verify/PRQ_abc123');
  answer = ok(made);
  assert.equal((await gateway.verify(payment)).kind, 'pending');
  for (const [name, a] of [...REFUSED, ...SILENCE]) {
    answer = a;
    const v = await gateway.verify(payment);
    assert.deepEqual([v.kind, v.data], ['unknown', null], name);
  }
});

test('G5 a payment made in the other mode, or with no request, is never asked about', async () => {
  answer = ok({ ...made, status: 'success', paid: true, pending_amount: 0 });
  assert.equal((await gateway.verify({ ...payment, terminalMode: 'live' })).kind, 'unknown');
  assert.equal((await gateway.verify({ ...payment, gatewayReference: null })).kind, 'unknown');
  assert.equal(seen.length, 0);
});

test('G6 presence: free only when online AND available are both true; anything unclear is unknown', async () => {
  const cases: Array<[unknown, string]> = [
    [{ online: true, available: true }, 'free'], [{ online: true, available: false }, 'busy'], [{ online: false, available: false }, 'offline'],
    [{ online: false, available: true }, 'offline'], [{ online: true }, 'unknown'], [{ available: true }, 'unknown'], [{ online: 'true', available: 'true' }, 'unknown'], [{}, 'unknown'],
  ];
  for (const [data, want] of cases) { answer = ok(data); assert.equal(await gateway.presence('T_9'), want, JSON.stringify(data)); }
  for (const [name, a] of [...REFUSED, ...SILENCE]) { answer = a; assert.equal(await gateway.presence('T_9'), 'unknown', name); }
});

test('G7 the terminal lookup: found, not found (404 only), or no answer; and delivery', async () => {
  answer = ok({ name: ' Booth one ', status: 'active', domain: 'test' });
  assert.deepEqual(await gateway.terminal('T_9'), { kind: 'found', name: 'Booth one', status: 'active', domain: 'test' });
  answer = () => json(404, { status: false });
  assert.deepEqual(await gateway.terminal('T_9'), { kind: 'not_found' });
  answer = () => json(401, { status: false });
  assert.deepEqual(await gateway.terminal('T_9'), { kind: 'unknown' });
  answer = ok({ delivered: true });
  assert.equal(await gateway.delivered('T_9', 'ev1'), true);
  answer = ok({ delivered: 'yes' });
  assert.equal(await gateway.delivered('T_9', 'ev1'), null);
});

test('G8 without a key nothing is sent', async () => {
  delete process.env.PAYSTACK_TERMINAL_KEY;
  try {
    assert.equal(gateway.isConfigured(), false);
    assert.equal((await gateway.verify(payment)).kind, 'unknown');
    assert.equal(await gateway.presence('T_9'), 'unknown');
    assert.equal(seen.length, 0);
  } finally {
    process.env.PAYSTACK_TERMINAL_KEY = KEY;
  }
});

test('G9 the answer to our request must echo exactly what we asked for, or it is not pushed', () => {
  assert.deepEqual(terminalRequestOf(made, 50_000, 'test'), { code: 'PRQ_abc123', id: '7001', offlineRef: OFFLINE });
  const wrong: Array<Record<string, unknown>> = [
    { amount: 49_999 }, { amount: '50000' }, { amount: 5_000_000 }, { currency: 'USD' }, { domain: 'live' }, { domain: undefined }, { paid: true },
    { request_code: 'abc' }, { request_code: null }, { request_code: 'PRQ_a/../b' }, { id: null }, { id: 1.5 }, { id: 'x' }, { offline_reference: 460001 }, { offline_reference: '' },
  ];
  for (const over of wrong) assert.equal(terminalRequestOf({ ...made, ...over }, 50_000, 'test'), null, JSON.stringify(over));
  assert.equal(terminalRequestOf(null, 50_000, 'test'), null);
});

test('G10 no key, offline reference or customer in any log line of the calls above; and no call that must never be made', () => {
  assert.ok(logs.length > 20);
  for (const secret of [KEY, OFFLINE, 'CUS_abc', 'Bearer']) assert.ok(!logs.some((l) => l.includes(secret)), secret);
  assert.ok(!Object.getOwnPropertyNames(HttpPaystackTerminalGateway.prototype).some((n) => /archive|notify|finalize|refund|commission/i.test(n)));
});
