import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Logger, type LoggerService } from '@nestjs/common';
import { MonnifyGateway } from './monnify.gateway';

/**
 * PAY-2: the Monnify adapter against a FAKE Monnify (its fetch replaced): no
 * network, no real key. Per-run invented credentials, so the log check below
 * can look for their exact values.
 */

const env = {
  MONNIFY_API_KEY: `MK_TEST_${randomBytes(5).toString('hex').toUpperCase()}`,
  MONNIFY_SECRET_KEY: randomBytes(16).toString('hex'),
  MONNIFY_CONTRACT_CODE: '1234567890',
  MONNIFY_REDIRECT_URL: 'https://api.example.test/monnify/return',
};
const BEARER = `bearer-${randomBytes(12).toString('hex')}`;
const CHECKOUT = 'https://sandbox.sdk.monnify.com/checkout/MNFY|20261202|000001';
const REF = 'QRP_0123456789abcdef01234567';

const saved: Record<string, string | undefined> = {};
const logs: string[] = [];
before(() => {
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const capture: LoggerService = {
    log: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
    warn: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => logs.push(a.map(String).join(' ')),
  };
  Logger.overrideLogger(capture);
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  Logger.overrideLogger(false);
});

interface Seen {
  url: string;
  method: string;
  auth: string;
  body: string;
}
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const login = (expiresIn = 3600) => json(200, { requestSuccessful: true, responseCode: '0', responseBody: { accessToken: BEARER, expiresIn } });
const initOk = (over: Record<string, unknown> = {}) =>
  json(200, {
    requestSuccessful: true,
    responseCode: '0',
    responseBody: { transactionReference: 'MNFY|20261202|000001', paymentReference: REF, apiKey: env.MONNIFY_API_KEY, checkoutUrl: CHECKOUT, enabledPaymentMethod: ['ACCOUNT_TRANSFER', 'CARD'], ...over },
  });
const query = (over: Record<string, unknown> = {}) =>
  json(200, {
    requestSuccessful: true,
    responseCode: '0',
    responseBody: { paymentReference: REF, paymentStatus: 'PAID', amountPaid: '1500.00', totalPayable: '1500.00', currency: 'NGN', ...over },
  });

let gateway: MonnifyGateway;
let seen: Seen[];
let answers: Array<(s: Seen) => Response>;
let clock: number;
beforeEach(() => {
  gateway = new MonnifyGateway();
  seen = [];
  answers = [];
  clock = 1_000_000;
  gateway.now = () => clock;
  gateway.http = (async (input: string | URL | Request, init?: RequestInit) => {
    const s: Seen = {
      url: String(input),
      method: init?.method ?? 'GET',
      auth: String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''),
      body: typeof init?.body === 'string' ? init.body : '',
    };
    seen.push(s);
    const next = answers.shift();
    assert.ok(next, `unexpected call to ${s.url}`);
    return next(s);
  }) as typeof fetch;
});

test('init: logs in with Basic apiKey:secretKey, then sends the exact naira amount and our reference', async () => {
  answers = [() => login(), () => initOk()];
  const result = await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'walk-in@example.test' });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.checkoutUrl, CHECKOUT);
  assert.equal(result.gatewayReference, 'MNFY|20261202|000001');
  assert.equal(seen[0].url, 'https://sandbox.monnify.com/api/v1/auth/login');
  assert.equal(seen[0].auth, `Basic ${Buffer.from(`${env.MONNIFY_API_KEY}:${env.MONNIFY_SECRET_KEY}`).toString('base64')}`);
  assert.equal(seen[1].url, 'https://sandbox.monnify.com/api/v1/merchant/transactions/init-transaction');
  assert.equal(seen[1].auth, `Bearer ${BEARER}`);
  assert.match(seen[1].body, /^\{"amount":1500\.00,/, 'the amount is the exact naira literal, built as text');
  const body = JSON.parse(seen[1].body) as Record<string, unknown>;
  assert.equal(body.paymentReference, REF);
  assert.equal(body.currencyCode, 'NGN');
  assert.equal(body.contractCode, env.MONNIFY_CONTRACT_CODE);
  assert.equal(body.redirectUrl, env.MONNIFY_REDIRECT_URL);
  // TRANSFER-1: one checkout, card and transfer; never USSD or phone number.
  assert.deepEqual(body.paymentMethods, ['CARD', 'ACCOUNT_TRANSFER']);
  assert.ok(!seen.some((s) => s.url.includes('/cards/charge')), 'the card-charge endpoint is never called');
});

test('init: amounts ending in 01 and 99 kobo, and a large one, go out exactly (money.test.ts covers 1 and 99 kobo)', async () => {
  for (const [kobo, literal] of [[2_001, '20.01'], [2_099, '20.99'], [10_000_000, '100000.00']] as const) {
    answers = [() => login(), () => initOk()];
    gateway = Object.assign(gateway, {});
    await gateway.initialize({ reference: REF, amountKobo: kobo, email: 'x@example.test' });
    assert.ok(seen.at(-1)!.body.startsWith(`{"amount":${literal},`), `${kobo} kobo sent as ${seen.at(-1)!.body.slice(0, 22)}`);
  }
});

test('init: an echo that does not match what we sent opens no checkout (refused)', async () => {
  for (const over of [
    { paymentReference: 'QRP_ffffffffffffffffffffffff' },
    { apiKey: 'MK_PROD_FAKE0KEY1' },
    { checkoutUrl: 'https://sandbox.sdk.monnify.com.evil.com/checkout/x' },
    { checkoutUrl: 'https://checkout.monnify.com/x' },
    // TRANSFER-1: the method set must come back exactly (any order).
    { enabledPaymentMethod: ['CARD'] },
    { enabledPaymentMethod: ['ACCOUNT_TRANSFER'] },
    { enabledPaymentMethod: ['CARD', 'ACCOUNT_TRANSFER', 'USSD'] },
    { enabledPaymentMethod: ['CARD', 'CARD'] },
    { enabledPaymentMethod: undefined },
  ]) {
    answers = [() => initOk(over)];
    if (seen.length === 0) answers.unshift(() => login());
    const result = await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' });
    assert.equal(result.outcome, 'refused', JSON.stringify(over));
    assert.equal(result.checkoutUrl, null);
  }
});

test('init: below Monnify\'s N20 minimum is refused before any call', async () => {
  const result = await gateway.initialize({ reference: REF, amountKobo: 1_999, email: 'x@example.test' });
  assert.equal(result.outcome, 'refused');
  assert.equal(seen.length, 0);
});

test('init: a 5xx or a dropped connection is unknown, never a refusal', async () => {
  answers = [() => login(), () => json(503, {})];
  assert.equal((await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' })).outcome, 'unknown');
  answers = [() => { throw new TypeError('network'); }];
  assert.equal((await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' })).outcome, 'unknown');
});

test('a duplicate paymentReference answer from Monnify is a refusal: no checkout, nothing reused', async () => {
  answers = [() => login(), () => json(400, { requestSuccessful: false, responseMessage: 'Duplicate payment reference', responseCode: '99' })];
  const result = await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' });
  assert.equal(result.outcome, 'refused');
  assert.equal(result.checkoutUrl, null);
});

test('the bearer is cached for an hour and renewed 5 minutes before it expires', async () => {
  answers = [() => login(3600), () => query(), () => query()];
  await gateway.verify(REF);
  clock += 54 * 60_000; // 54 minutes later: still cached
  await gateway.verify(REF);
  assert.equal(seen.filter((s) => s.url.endsWith('/auth/login')).length, 1);
  clock += 2 * 60_000; // 56 minutes: inside the last 5, renewed
  answers = [() => login(3600), () => query()];
  await gateway.verify(REF);
  assert.equal(seen.filter((s) => s.url.endsWith('/auth/login')).length, 2);
});

test('a 401 renews the bearer once and repeats the call', async () => {
  answers = [() => login(), () => json(401, {}), () => login(), () => query()];
  assert.equal((await gateway.verify(REF)).kind, 'success');
  assert.equal(seen.filter((s) => s.url.endsWith('/auth/login')).length, 2);
});

test('verify: GET v2 query by our paymentReference; statuses map, and only PAID can lead to success', async () => {
  const cases: Array<[string, string]> = [['PAID', 'success'], ['FAILED', 'failed'], ['EXPIRED', 'abandoned'], ['PENDING', 'pending'],
    ['PARTIALLY_PAID', 'pending'], ['OVERPAID', 'pending'], ['REVERSED', 'pending'], ['MYSTERY', 'pending']];
  answers = [() => login()];
  for (const [paymentStatus, kind] of cases) {
    answers.push(() => query({ paymentStatus }));
    assert.equal((await gateway.verify(REF)).kind, kind, paymentStatus);
  }
  assert.ok(seen.some((s) => s.url === `https://sandbox.monnify.com/api/v2/merchant/transactions/query?paymentReference=${REF}`));
});

test('verify: an answer for another reference is never taken (unknown); 404 is not found', async () => {
  answers = [() => login(), () => query({ paymentReference: 'QRP_ffffffffffffffffffffffff' }), () => json(404, {})];
  assert.equal((await gateway.verify(REF)).kind, 'unknown');
  assert.equal((await gateway.verify(REF)).kind, 'not_found');
});

test('no secret, key, bearer, Basic credential or checkout link appears in any log line', async () => {
  logs.length = 0;
  answers = [() => login(), () => initOk({ paymentReference: 'QRP_ffffffffffffffffffffffff' }), () => query({ paymentStatus: 'OVERPAID' }),
    () => json(503, {}), () => { throw new TypeError('network'); }];
  await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' });
  await gateway.verify(REF);
  await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' });
  await gateway.initialize({ reference: REF, amountKobo: 150_000, email: 'x@example.test' });
  assert.ok(logs.length >= 3, `expected log lines to check, got ${logs.length}`);
  const basic = Buffer.from(`${env.MONNIFY_API_KEY}:${env.MONNIFY_SECRET_KEY}`).toString('base64');
  for (const secret of [env.MONNIFY_SECRET_KEY, env.MONNIFY_API_KEY, BEARER, basic, CHECKOUT, 'MNFY|']) {
    const leaked = logs.filter((l) => l.includes(secret));
    assert.deepEqual(leaked, [], `a log line holds a secret value (${secret.slice(0, 6)}...)`);
  }
});
