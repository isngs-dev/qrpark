import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { isValidMonnifySignature } from './monnify.signature';

/** PAY-2: the webhook signature, over the RAW body. A per-run secret; no real key. */

const secret = randomBytes(16).toString('hex');
const body = Buffer.from('{"eventType":"SUCCESSFUL_TRANSACTION","eventData":{"paymentReference":"QRP_x"}}');
const sign = (b: Buffer, key = secret) => createHmac('sha512', key).update(b).digest('hex');

test('a body signed with our client secret (lowercase hex HMAC-SHA512) passes (control)', () => {
  assert.equal(isValidMonnifySignature(body, sign(body), secret), true);
  assert.equal(isValidMonnifySignature(body, sign(body).toUpperCase(), secret), true, 'hex case does not matter');
});

test('a missing, malformed, wrong-key or wrong-body signature is refused', () => {
  assert.equal(isValidMonnifySignature(body, undefined, secret), false);
  assert.equal(isValidMonnifySignature(body, '', secret), false);
  assert.equal(isValidMonnifySignature(body, 'abc', secret), false);
  assert.equal(isValidMonnifySignature(body, sign(body, 'another-secret'), secret), false);
  assert.equal(isValidMonnifySignature(Buffer.from(body.toString().replace('QRP_x', 'QRP_y')), sign(body), secret), false);
  assert.equal(isValidMonnifySignature(body, sign(body), undefined), false, 'no secret configured: nothing passes');
  assert.equal(isValidMonnifySignature(undefined, sign(body), secret), false);
});

test('the raw bytes count: the same JSON re-serialised differently does not pass', () => {
  const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
  assert.equal(isValidMonnifySignature(pretty, sign(body), secret), false);
});
