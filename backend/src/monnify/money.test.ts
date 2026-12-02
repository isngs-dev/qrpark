import { test } from 'node:test';
import assert from 'node:assert/strict';
import { koboToNairaLiteral, nairaToKobo } from './money';

/** PAY-2: kobo <-> naira at the Monnify edge, exact, no floating point. */

test('kobo to naira is exact on the edge values', () => {
  assert.equal(koboToNairaLiteral(1), '0.01');
  assert.equal(koboToNairaLiteral(99), '0.99');
  assert.equal(koboToNairaLiteral(100), '1.00');
  assert.equal(koboToNairaLiteral(150_000), '1500.00');
  assert.equal(koboToNairaLiteral(0), '0.00');
  assert.equal(koboToNairaLiteral(Number.MAX_SAFE_INTEGER), '90071992547409.91');
});

test('kobo to naira refuses what is not a non-negative safe integer', () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
    assert.throws(() => koboToNairaLiteral(bad), /non-negative safe integer/, String(bad));
  }
});

test('naira back to kobo is exact, as a string or a JSON number', () => {
  assert.equal(nairaToKobo('0.01'), 1);
  assert.equal(nairaToKobo('0.99'), 99);
  assert.equal(nairaToKobo('1.00'), 100);
  assert.equal(nairaToKobo('1'), 100);
  assert.equal(nairaToKobo('1500.00'), 150_000);
  assert.equal(nairaToKobo('1500.5'), 150_050);
  assert.equal(nairaToKobo('90071992547409.91'), Number.MAX_SAFE_INTEGER);
  assert.equal(nairaToKobo(1500), 150_000);
  assert.equal(nairaToKobo(0.1), 10);
  assert.equal(nairaToKobo(100.07), 10_007);
});

test('the round trip is the identity on the edge values', () => {
  for (const kobo of [1, 99, 100, 150_000, 123_456_789, Number.MAX_SAFE_INTEGER]) {
    assert.equal(nairaToKobo(koboToNairaLiteral(kobo)), kobo, String(kobo));
  }
});

test('anything that is not an exact naira amount is null, so it can never match', () => {
  for (const bad of ['1.005', '1e3', '-1', '-0.01', '', ' ', '1,500.00', '01.00', '.5', '1.', 'NaN', '0x10', '90071992547409.92', null, undefined, {}, 1e21, -5, Number.NaN]) {
    assert.equal(nairaToKobo(bad), null, JSON.stringify(bad));
  }
});
