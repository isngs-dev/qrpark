import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterLine, balanceLine, handedOverLine, historyLine, monthLabel, reasonError, usedLine, wholeNumber } from '../lib/tout-types.ts';
import { AUDIT_ACTION_LABELS } from '../lib/reports-types.ts';

/** TOUT-1: the "Cash (Tout)" page's words (the backend counts; these only say it) and source checks. */

test('U1 the lines: used of size, left or over; the running balance; handed over N slots ₦X; taken after the mark', () => {
  const lines = [
    usedLine({ size: 50, used: 12, left: 38 }),
    usedLine({ size: 50, used: 52, left: -2 }),
    balanceLine(38),
    balanceLine(1),
    balanceLine(0),
    balanceLine(-2),
    handedOverLine({ count: 48, kobo: 2_400_000 }),
    handedOverLine({ count: 1, kobo: 50_000 }),
    afterLine({ after: { count: 0, kobo: 0 } }),
    afterLine({ after: { count: 3, kobo: 150_000 } }),
    afterLine({ after: { count: 1, kobo: 50_000 } }),
  ];
  for (const l of lines) console.log(`  ${l}`);
  assert.deepEqual(lines, [
    '12 of 50 used · 38 left',
    '52 of 50 used · 2 over',
    '38 slots left',
    '1 slot left',
    '0 slots left',
    '2 slots over',
    'handed over: 48 slots, ₦24,000.00',
    'handed over: 1 slot, ₦500.00',
    null,
    'taken after the mark: 3 payments, ₦1,500.00',
    'taken after the mark: 1 payment, ₦500.00',
  ]);
});

test('U2 the inputs: an undo reason is required (3-300 characters); sizes are whole numbers in range; months by name', () => {
  assert.ok(reasonError(''));
  assert.ok(reasonError('  ab '));
  assert.equal(reasonError('Marked the wrong batch'), null);
  assert.ok(reasonError('x'.repeat(301)));
  assert.equal(wholeNumber('50', 1, 1000), 50);
  assert.equal(wholeNumber('0', 1, 1000), null);
  assert.equal(wholeNumber('0', 0, 1000), 0);
  assert.equal(wholeNumber('1001', 1, 1000), null);
  assert.equal(wholeNumber('2.5', 1, 1000), null);
  assert.equal(wholeNumber('-1', 0, 1000), null);
  assert.equal(monthLabel('2026-12'), 'December 2026');
  assert.equal(monthLabel('2027-01'), 'January 2027');
  assert.equal(historyLine({ action: 'MARKED', at: '', by: 'Ada', count: 48, kobo: 2_400_000, reason: null }), 'marked (48 slots, ₦24,000.00)');
  assert.equal(historyLine({ action: 'UNDONE', at: '', by: 'Ada', count: 48, kobo: 2_400_000, reason: 'Wrong batch' }), 'undone: "Wrong batch"');
});

test('U3 the page: in the sidebar; the empty state; every write is a Server Action to /admin/tout only; undo needs a reason; no id shown', () => {
  const layout = readFileSync(new URL('../app/(portal)/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /href: '\/tout', label: 'Cash \(Tout\)'/);
  const page = readFileSync(new URL('../app/(portal)/tout/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /o\.message \?\? 'No batch recorded yet'/);
  assert.match(page, /handedOverLine\(b\.handedOver\)/);
  assert.match(page, /afterLine\(b\.handedOver\)/);
  assert.doesNotMatch(page, /\.id\b/, 'the page shows batch numbers, never an id');
  const actions = readFileSync(new URL('../lib/tout-actions.ts', import.meta.url), 'utf8');
  assert.match(actions, /^'use server';/);
  const paths = [...actions.matchAll(/api(?:<[^>]*>)?\(`?'?([^'`,]+)/g)].map((m) => m[1]);
  console.log(`  backend calls: ${paths.join(' | ')}`);
  assert.ok(paths.length === 5 && paths.every((p) => p.startsWith('/admin/tout')), paths.join(','));
  assert.match(actions, /const bad = reasonError\(reason\);\s*if \(bad\) return \{ error: bad \};/);
  const forms = readFileSync(new URL('../app/(portal)/tout/tout-forms.tsx', import.meta.url), 'utf8');
  assert.match(forms, /name="reason" required minLength=\{3\}/);
});

test('U4 the audit view names the four Tout actions', () => {
  assert.equal(AUDIT_ACTION_LABELS.TOUT_BATCH_STARTED, 'Tout batch recorded');
  assert.equal(AUDIT_ACTION_LABELS.TOUT_BATCH_SIZE_CHANGED, 'Tout batch size corrected');
  assert.equal(AUDIT_ACTION_LABELS.TOUT_HANDED_OVER, 'Cash handed over to Tout (marked)');
  assert.equal(AUDIT_ACTION_LABELS.TOUT_HANDED_OVER_UNDONE, 'Cash handed over to Tout: mark undone');
});
