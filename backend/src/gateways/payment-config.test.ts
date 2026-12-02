import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPaymentConfig } from './payment-config';
import { paymentProviderSetting } from './payment-gateway';

/** PAY-2: what stops the server from starting. Invented values; no real key. */

const monnify = {
  PAYMENT_PROVIDER: 'monnify',
  MONNIFY_API_KEY: 'MK_TEST_FAKE0KEY1',
  MONNIFY_SECRET_KEY: 'fake-secret',
  MONNIFY_CONTRACT_CODE: '0000000000',
  MONNIFY_REDIRECT_URL: 'https://api.example.test/monnify/return',
};

test('PAYMENT_PROVIDER: paystack by default, paystack or monnify, case and spaces ignored', () => {
  assert.equal(paymentProviderSetting(undefined), 'PAYSTACK');
  assert.equal(paymentProviderSetting(''), 'PAYSTACK');
  assert.equal(paymentProviderSetting(' Paystack '), 'PAYSTACK');
  assert.equal(paymentProviderSetting('MONNIFY'), 'MONNIFY');
});

test('an invalid PAYMENT_PROVIDER stops the server from starting', () => {
  for (const bad of ['flutterwave', 'paystack,monnify', 'monify', 'true', '1']) {
    assert.throws(() => assertPaymentConfig({ PAYMENT_PROVIDER: bad }), /PAYMENT_PROVIDER must be "paystack" or "monnify"/, bad);
  }
});

test('a live or non-sandbox Monnify key stops the server, whatever the provider', () => {
  for (const provider of ['paystack', 'monnify']) {
    assert.throws(() => assertPaymentConfig({ ...monnify, PAYMENT_PROVIDER: provider, MONNIFY_API_KEY: 'MK_PROD_FAKE0KEY1' }), /LIVE key/);
    assert.throws(() => assertPaymentConfig({ ...monnify, PAYMENT_PROVIDER: provider, MONNIFY_API_KEY: 'FAKE' }), /not a sandbox key/);
  }
});

test('monnify without one of its variables, or with an http redirect, stops the server', () => {
  for (const name of ['MONNIFY_API_KEY', 'MONNIFY_SECRET_KEY', 'MONNIFY_CONTRACT_CODE', 'MONNIFY_REDIRECT_URL']) {
    assert.throws(() => assertPaymentConfig({ ...monnify, [name]: '' }), new RegExp(name), name);
  }
  assert.throws(() => assertPaymentConfig({ ...monnify, MONNIFY_REDIRECT_URL: 'http://api.example.test/monnify/return' }), /must be an https/);
});

test('valid settings pass (control): paystack alone, and monnify with every variable', () => {
  assert.doesNotThrow(() => assertPaymentConfig({}));
  assert.doesNotThrow(() => assertPaymentConfig({ PAYMENT_PROVIDER: 'paystack' }));
  assert.doesNotThrow(() => assertPaymentConfig(monnify));
});
