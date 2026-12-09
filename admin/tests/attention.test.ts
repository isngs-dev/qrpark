import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ATTENTION_LABELS, attentionState } from '../lib/attention-types.ts';

/** TRANSFER-1: the "Transfers needing attention" page. */

test('the list shown is open unless the address asks for handled or all; anything else is open', () => {
  assert.equal(attentionState(undefined), 'open');
  assert.equal(attentionState('handled'), 'handled');
  assert.equal(attentionState(['all', 'open']), 'all');
  for (const bad of ['', 'OPEN', 'everything', '../x']) assert.equal(attentionState(bad), 'open', bad);
});

test('every reason the backend can give has a label', () => {
  assert.deepEqual(Object.keys(ATTENTION_LABELS).sort(), ['AMOUNT_MISMATCH', 'OVER_PAYMENT', 'PART_PAYMENT', 'PASS_CANCELLED', 'REJECTED', 'REVERSED', 'UNEXPECTED_METHOD']);
});

test('"Handled off-system" is a Server Action that sends only the note, never a status, amount or method', () => {
  const src = readFileSync(new URL('../lib/attention-actions.ts', import.meta.url), 'utf8');
  assert.ok(src.startsWith("'use server';"));
  assert.match(src, /\/admin\/payments\/\$\{id\}\/attention-handled`, \{ method: 'POST', body: note \? \{ note \} : \{\} \}/);
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace("method: 'POST'", '');
  for (const word of ['status', 'amount', 'method']) {
    assert.ok(!code.includes(word), word);
  }
});

test('the attention page shows no token, checkout link or gateway answer field', () => {
  const types = readFileSync(new URL('../lib/attention-types.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../app/(portal)/attention/page.tsx', import.meta.url), 'utf8');
  for (const word of ['token', 'checkoutUrl', 'gatewayEvent', 'paystackEvent']) {
    assert.ok(!new RegExp(`\b${word}\??:`).test(types), `types: ${word}`);
    assert.ok(!page.includes(`.${word}`), `page: ${word}`);
  }
});
