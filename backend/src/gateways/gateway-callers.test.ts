import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * PAY-2 (condition C), on the source: no code holds a gateway directly. Every
 * caller - the settlement, the delayed checks, the sweep, the late check,
 * cancel, the window, start - reaches a gateway only through GatewayRegistry:
 * forPayment(payment) for an existing payment, current() for a new one. The
 * runtime half is in payments/provider.lifecycle.test.ts.
 */

const SRC = join(__dirname, '..', '..', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'test-support' ? [] : sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

const rel = (p: string) => relative(SRC, p).replace(/\\/g, '/');
const code = (p: string) => readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

/** The only files that may name a gateway class: each gateway itself, the registry, and the wiring. */
const MAY_HOLD = new Set(['paystack/paystack.gateway.ts', 'monnify/monnify.gateway.ts', 'gateways/payment-gateway.ts', 'app.module.ts', 'paystack/terminal.gateway.ts']);

test('no file but the registry and the wiring holds the Paystack, Monnify or card terminal gateway', () => {
  const files = sources(SRC);
  assert.ok(files.length > 20, `scanned only ${files.length} files`);
  const holders = files.filter((f) => /\b(PaystackGateway|HttpPaystackGateway|MonnifyGateway|PaystackTerminalGateway|HttpPaystackTerminalGateway)\b/.test(code(f))).map(rel).sort();
  assert.deepEqual(holders.filter((f) => !MAY_HOLD.has(f)), [], 'these files hold a gateway directly');
  assert.ok(holders.includes('gateways/payment-gateway.ts'));
});

test('every verify call goes through a gateway taken from the registry', () => {
  const callers = sources(SRC).filter((f) => !MAY_HOLD.has(rel(f)));
  for (const f of callers) {
    const text = code(f);
    // A gateway verify is ".verify(" on a value; argon2.verify (passwords) is not a gateway.
    for (const m of text.matchAll(/(\w+(?:\.\w+)*)\s*\.\s*verify\s*\(/g)) {
      if (m[1] === 'argon2') continue;
      assert.ok(m[1] === 'gateway', `${rel(f)} calls ${m[1]}.verify(): a verify must be on a gateway from the registry`);
    }
  }
  const settlement = code(join(SRC, 'payments', 'settlement.service.ts'));
  assert.ok(settlement.includes('this.gateways.forPayment(payment)'), 'the settlement picks the gateway by the payment');
  const payments = code(join(SRC, 'payments', 'payments.service.ts'));
  assert.ok(payments.includes('this.gateways.forPayment(payment)'), 'cancel picks the gateway by the payment');
  assert.ok(payments.includes('this.gateways.current()'), 'start uses the setting, for a new payment only');
});
