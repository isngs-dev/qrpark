import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertTerminalConfig, onlineRefusedWhileLive, terminalModeSetting } from './terminal-config';

/** TERM-1: the terminal key and mode, checked at start. Every value here is invented. */

const start = (key: string | undefined, mode: string | undefined) => assertTerminalConfig({ PAYSTACK_TERMINAL_KEY: key, PAYSTACK_TERMINAL_MODE: mode } as NodeJS.ProcessEnv);

test('K1 the whole key and mode table: what starts and what stops the server', () => {
  const T = 'rk_test_invented1';
  const L = 'rk_live_invented1';
  const starts: Array<[string | undefined, string | undefined]> = [
    [undefined, undefined], ['', ''], ['', 'test'], [T, undefined], [T, 'test'], [T, ' TEST '], [` ${T} `, 'test'], [L, 'live'],
  ];
  for (const [key, mode] of starts) assert.doesNotThrow(() => start(key, mode), `${key} / ${mode}`);
  const stops: Array<[string | undefined, string | undefined]> = [
    // the other mode's key
    [L, undefined], [L, 'test'], [T, 'live'],
    // live needs a key
    [undefined, 'live'], ['', 'live'], ['  ', 'live'],
    // a full secret key, a public key, anything else, in either mode
    ['sk_test_invented1', 'test'], ['sk_live_invented1', 'test'], ['sk_test_invented1', 'live'], ['sk_live_invented1', 'live'],
    ['pk_test_invented1', 'test'], ['pk_live_invented1', 'live'], ['invented', 'test'], ['rk_test_', 'test'], ['rk_live_', 'live'], ['rk_test_a b', 'test'],
    ['RK_TEST_invented1', 'test'], [`x${T}`, 'test'],
    // a mode we do not know
    [T, 'production'], [L, 'Live!'], ['', 'on'],
  ];
  for (const [key, mode] of stops) assert.throws(() => start(key, mode), /PAYSTACK_TERMINAL_(KEY|MODE)/, `${key} / ${mode}`);
});

test('K2 a refusal names the variable, never the value', () => {
  for (const [key, mode] of [['sk_live_UNIQUEVALUE', 'test'], ['rk_test_UNIQUEVALUE', 'live'], ['rk_test_x', 'UNIQUEVALUE']]) {
    assert.throws(() => start(key, mode), (e: Error) => !e.message.includes('UNIQUEVALUE') && !String(e.stack).includes('UNIQUEVALUE'));
  }
});

test('K3 Pay online (test mode) is refused only while the terminal is live', () => {
  assert.equal(terminalModeSetting(undefined), 'test');
  assert.equal(onlineRefusedWhileLive({}), null);
  assert.equal(onlineRefusedWhileLive({ PAYSTACK_TERMINAL_MODE: 'test' }), null);
  assert.match(onlineRefusedWhileLive({ PAYSTACK_TERMINAL_MODE: 'live' })!, /test mode/);
});
