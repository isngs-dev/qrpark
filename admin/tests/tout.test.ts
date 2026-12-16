import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  afterLine, balanceLine, boxes, cashCell, dayHref, handedOverLine, heroLine, historyLine, lagosClock, monthLabel, reasonError, signed, slotCell, sumLine,
  toutCell, usedCell, usedLine, usedSub, weekdayLabel, wholeNumber,
} from '../lib/tout-types.ts';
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

// ------------------------------------------------------------------ TOUT-2: day-wise cash

test('TP1 a Tout cell: the number, or "—" for null (before the first batch); never 0 for null', () => {
  const cells = [toutCell(null), toutCell(undefined), toutCell(0), toutCell(49), toutCell(-3), usedCell(null, null), usedCell(12, 600_000), usedCell(1, 50_000), usedCell(0, 0)];
  console.log(`  ${cells.join(' | ')}`);
  assert.deepEqual(cells, ['—', '—', '0', '49', '-3', '—', '12 slots (₦6,000.00)', '1 slot (₦500.00)', '0 slots (₦0.00)']);
});

test('TP2 a cash cell as the monthly table: "₦15,500.00 (31)"; "—" when the backend sent none', () => {
  const cells = [cashCell({ count: 31, kobo: 1_550_000 }), cashCell({ count: 0, kobo: 0 }), cashCell(undefined)];
  console.log(`  ${cells.join(' | ')}`);
  assert.deepEqual(cells, ['₦15,500.00 (31)', '₦0.00 (0)', '—']);
});

test('TP3 the page: sections in order (current batch, record, day-wise, monthly, batches, settings), each with a line under its title', () => {
  const src = readFileSync(new URL('../app/(portal)/tout/page.tsx', import.meta.url), 'utf8');
  const titles = ['title="Current batch"', 'title="Record a new batch"', 'title="Day-wise cash"', 'title="Monthly cash"', 'title="Batches"', 'title="Settings"'];
  const at = titles.map((x) => src.indexOf(x));
  console.log(`  ${titles.map((x, i) => `${x.slice(7, -1)}@${at[i]}`).join(', ')}`);
  assert.ok(at.every((i) => i > 0), 'every section is there');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in this order');
  for (let i = 0; i < titles.length; i++) {
    const tag = src.slice(at[i], i + 1 < titles.length ? at[i + 1] : undefined);
    assert.match(tag.slice(0, 400), /description=/, `${titles[i]} has a line under its title`);
  }
  assert.ok(!src.includes('Daily record'), 'the old title is gone');
});

// ------------------------------------------------------------------ TOUT-3: the day page

test('TP4 the boxes: filled in order (before, this day, free), 1 to size; a strip of 50 with 45 before and 5 this day', () => {
  const b = boxes({ size: 50, usedBefore: 45, usedThisDay: 5 });
  const runs = b.map((x) => x.state[0]).join('');
  console.log(`  ${runs}`);
  assert.equal(b.length, 50);
  assert.deepEqual(b.map((x) => x.n), Array.from({ length: 50 }, (_, i) => i + 1));
  assert.equal(runs, 'b'.repeat(45) + 'd'.repeat(5));
  assert.equal(boxes({ size: 5, usedBefore: 0, usedThisDay: 2 }).map((x) => x.state).join(','), 'day,day,free,free,free');
  assert.equal(boxes({ size: 3, usedBefore: 0, usedThisDay: 0 }).every((x) => x.state === 'free'), true);
});

test('TP5 the words: slot "3·5" / "over" / "over · later 4·1"; the one-line answer; +/−; the date, the clock, the address', () => {
  const lines = [
    slotCell({ slot: '3·5', overAtTheTime: false }),
    slotCell({ slot: null, overAtTheTime: true }),
    slotCell({ slot: '4·1', overAtTheTime: true }),
    heroLine({ carriesOver: 45 }, true),
    heroLine({ carriesOver: 1 }, false),
    heroLine({ carriesOver: -3 }, true),
    heroLine({ carriesOver: -3 }, false),
    signed(50, '+'),
    signed(12, '−'),
    signed(0, '+'),
    sumLine({ carriedIn: 7, received: 50, used: 12 }),
    usedSub(12, 850_000),
    usedSub(1, 50_000),
    weekdayLabel('2026-12-15'),
    weekdayLabel('2026-02-30'),
    lagosClock('2026-12-15T12:42:00Z'),
    lagosClock('2026-12-15T23:05:00Z'),
    dayHref('2026-12-15'),
    dayHref('../x'),
  ];
  for (const l of lines) console.log(`  ${l}`);
  assert.deepEqual(lines, [
    '3·5',
    'over',
    'over · later 4·1',
    '45 slots left · carries to tomorrow (so far)',
    '1 slot carried over to the next day',
    '3 slots over · more cash tickets than slots from Tout (so far)',
    '3 slots over at the end of the day · more cash tickets than slots from Tout',
    '+ 50',
    '− 12',
    '0',
    '7 + 50 − 12',
    '12 cash tickets · ₦8,500.00',
    '1 cash ticket · ₦500.00',
    'Tue 15 Dec 2026',
    '2026-02-30',
    '13:42',
    '00:05',
    '/tout/day/2026-12-15',
    '/tout',
  ]);
});

test('TP6 the day page: arrows, the four numbers, strips, tickets (no plate, id, reference or token), the today note, the print sheet with signature lines', () => {
  const src = readFileSync(new URL('../app/(portal)/tout/day/[date]/page.tsx', import.meta.url), 'utf8');
  for (const must of [
    "api<ToutDaySheet>(`/admin/tout/day?date=${date}`)",
    "<DayArrow to={d.prev} dir=\"prev\" />",
    "<DayArrow to={d.next} dir=\"next\" />",
    'label="Carried in"',
    'label="Received"',
    "label={d.today ? 'Used today' : 'Used'}",
    "label={d.today ? 'Carries to tomorrow' : 'Carried over'}",
    'heroLine(f, d.today)',
    'd.batches.map((s) =>',
    'd.today ? MOVING_NOTE',
    'tout-sheet hidden print:block',
    'Office: name, signature, date',
    'Tout: name, signature, date',
    '<PrintButton />',
    'md:hidden',
  ]) assert.ok(src.includes(must), must);
  for (const never of [/\.plate\b/, /\.id\b/, /\.reference\b/, /\.token\b/, /new Date\(\)/]) assert.doesNotMatch(src, never);
  assert.ok(src.includes('lagosTime(d.asOf)'), 'the sheet\'s time is the backend\'s');
  const shown = [...src.matchAll(/\bt\.(\w+)/g)].map((m) => m[1]);
  console.log(`  ticket fields drawn: ${[...new Set(shown)].sort().join(', ')}`);
  assert.deepEqual([...new Set(shown)].sort(), ['at', 'kobo', 'operator', 'overAtTheTime', 'slot', 'ticketNumber', 'vehicle']);
  const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
  assert.match(css, /body:has\(\.tout-sheet\) \.tout-sheet thead \{\s*display: table-header-group;/);
});

test('TP7 the main page keeps its sections; each day-wise row opens its day; no "include pass cash" anywhere; the first batch says counting starts now', () => {
  const page = readFileSync(new URL('../app/(portal)/tout/page.tsx', import.meta.url), 'utf8');
  const forms = readFileSync(new URL('../app/(portal)/tout/tout-forms.tsx', import.meta.url), 'utf8');
  const actions = readFileSync(new URL('../lib/tout-actions.ts', import.meta.url), 'utf8');
  assert.match(page, /<Link href=\{dayHref\(d\.date\)\}/);
  // Forms and actions: no pass-cash setting at all. The page keeps its existing "pass cash not included" labels
  // (the backend now always answers false) but never passes the setting to a form.
  for (const [name, src] of [['forms', forms], ['actions', actions]]) assert.doesNotMatch(src, /includePassCash|Include pass cash/i, name);
  assert.doesNotMatch(page, /settings\.includePassCash|Include pass cash/i);
  assert.match(forms, /if \(first && !window\.confirm\(`Record the first batch from Tout\? \$\{FIRST_BATCH_CONFIRM\}`\)\) e\.preventDefault\(\);/);
  assert.match(page, /first=\{o\.current === null\}/);
  console.log('  day link, no pass-cash setting, first-batch confirm: present');
});
