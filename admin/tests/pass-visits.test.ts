import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLOSE_REASON_MAX, closeReason, flagLabel, visitState, visitsQuery } from '../lib/pass-visits-types.ts';

/** PASS-3: the Visits page's helpers and its source rules. */

const ROOT = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const PAGE = 'app/(portal)/pass-visits/page.tsx';
const FORM = 'app/(portal)/pass-visits/close-visit-form.tsx';
const PASS_PAGE = 'app/(portal)/passes/[id]/page.tsx';
const TYPES = 'lib/pass-visits-types.ts';
const ACTIONS = 'lib/passes-actions.ts';
/** The code only: comments may name what is not there. */
const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');

test('the tab is one of Inside now, Closed, Flagged; anything else is Inside now', () => {
  assert.equal(visitState('closed'), 'closed');
  assert.equal(visitState(['flagged', 'x']), 'flagged');
  for (const bad of [undefined, '', 'all', 'INSIDE', "inside' OR 1=1"]) assert.equal(visitState(bad), 'inside', String(bad));
});

test('the backend query keeps only state, from+to (both, as dates, not for Inside now), q and page', () => {
  assert.equal(visitsQuery('inside', {}), 'state=inside');
  assert.equal(visitsQuery('inside', { from: '2026-12-01', to: '2026-12-09' }), 'state=inside', 'Inside now has no range');
  assert.equal(visitsQuery('closed', {}), 'state=closed', 'no range: the backend default (last 7 days)');
  assert.equal(visitsQuery('closed', { from: '2026-12-01', to: '2026-12-09' }), 'state=closed&from=2026-12-01&to=2026-12-09');
  assert.equal(visitsQuery('flagged', { from: '2026-12-01' }), 'state=flagged', 'a half range is dropped, not guessed');
  assert.equal(visitsQuery('closed', { from: '1 Dec', to: '2026-12-09' }), 'state=closed');
  assert.equal(visitsQuery('inside', { q: '  abc 1 ', page: '2' }), 'state=inside&q=abc+1&page=2');
  assert.equal(visitsQuery('inside', { page: '0' }), 'state=inside');
  assert.equal(visitsQuery('inside', { page: '-1' }), 'state=inside');
  assert.equal(visitsQuery('inside', { state: 'closed', phone: '0803', token: 'x', passId: 'y' }), 'state=inside', 'nothing else passes');
  assert.equal(new URLSearchParams(visitsQuery('inside', { q: 'x'.repeat(200) })).get('q')?.length, 60);
});

test('a flag in plain words: second exit, no entry, expired; none for a normal visit', () => {
  assert.equal(flagLabel({ expiredAtExit: false, unmatchedExit: null }), null);
  assert.equal(flagLabel({ expiredAtExit: true, unmatchedExit: null }), 'Expired at exit');
  assert.equal(flagLabel({ expiredAtExit: false, unmatchedExit: 'DUPLICATE_EXIT' }), 'Second exit scan');
  assert.equal(flagLabel({ expiredAtExit: false, unmatchedExit: 'NO_OPEN_ENTRY' }), 'No entry scan');
  assert.equal(flagLabel({ expiredAtExit: true, unmatchedExit: 'NO_OPEN_ENTRY' }), 'No entry scan · Expired at exit');
});

test('Close this visit needs a reason of 1 to 200 characters, trimmed', () => {
  assert.equal(CLOSE_REASON_MAX, 200);
  assert.equal(closeReason('  Exit scan missed  '), 'Exit scan missed');
  for (const bad of ['', '   ', 'x'.repeat(201)]) assert.equal(closeReason(bad), null, `${bad.length} characters`);
  assert.equal(closeReason('x'.repeat(200))?.length, 200);
});

test('condition 1: Inside now highlights a row by the backend\'s fromEarlierDay, and the earlier-day count is at the top', () => {
  const page = code(read(PAGE));
  // The row is marked and coloured from the backend's flag, never from a date worked out here.
  assert.match(page, /data-earlier-day=\{r\.fromEarlierDay \? 'yes' : undefined\}/);
  assert.match(page, /className=\{r\.fromEarlierDay \? 'bg-pending-wash[^']*' : '[^']*'\}/);
  assert.match(page, /\{r\.fromEarlierDay \? <span className="ml-2"><Pill tone="pending">Earlier day: exit not scanned\?<\/Pill><\/span> : null\}/);
  // The two counts are the backend's, drawn before the tabs and the table.
  const counts = page.indexOf('data-testid="visit-counts"');
  assert.ok(counts > 0, 'the counts block');
  assert.ok(counts < page.indexOf('VISIT_TABS.map') && counts < page.indexOf('<InsideTable'), 'the counts are at the top');
  assert.match(page, /\{v\.counts\.insideNow\}/);
  assert.match(page, /\{v\.counts\.insideFromEarlierDay\}/);
  assert.match(page, /v\.counts\.insideFromEarlierDay > 0 \? 'border-pending bg-pending-wash'/, 'the count is highlighted when not zero');
  assert.doesNotMatch(page, /rows\.(filter|reduce)\(/, 'no count of its own');
  assert.doesNotMatch(page, /lagosDay\(|lagos_date|today\s*[<>]/, 'no day decided here');
});

test('the pass page: an inside-now badge (highlighted for an earlier day), Close this visit, and the visit history', () => {
  const page = code(read(PASS_PAGE));
  assert.match(page, /const inside = p\.insideNow \?\? null;/);
  assert.match(page, /data-testid="inside-now"/);
  assert.match(page, /<Pill tone=\{inside\.fromEarlierDay \? 'pending' : 'good'\}>/);
  assert.match(page, /<CloseVisitForm visitId=\{inside\.visitId\} passId=\{p\.id\} \/>/);
  assert.match(page, /<Card title="Visits"/);
  assert.match(page, /visits\.map\(\(v\) =>/);
});

test('Close this visit is a Server Action (POST) that refuses an empty reason before calling the backend; the form requires one', () => {
  const actions = read(ACTIONS);
  assert.match(actions, /^'use server';/);
  const body = /export async function closePassVisit\([\s\S]*?\n\}/.exec(actions)?.[0] ?? '';
  assert.ok(body, 'closePassVisit');
  assert.ok(body.indexOf('closeReason(') > 0 && body.indexOf('closeReason(') < body.indexOf('await api('), 'the reason is checked first');
  assert.match(body, /if \(!reason\) return \{ error:/);
  assert.match(body, /api\(`\/admin\/pass-visits\/\$\{visitId\}\/close`, \{ method: 'POST', body: \{ reason \} \}\)/);
  assert.match(body, /if \(!isId\(visitId\) \|\| !isId\(passId\)\)/);
  const form = read(FORM);
  assert.match(form, /^'use client';/);
  assert.match(form, /name="reason"\s+required\s+maxLength=\{CLOSE_REASON_MAX\}/);
  assert.match(form, /useActionState<ActionState, FormData>\(closePassVisit, \{\}\)/);
});

test('the Visits page is read-only but for the close form, and shows no phone, email, receipt or token', () => {
  const page = code(read(PAGE));
  const imports = [...page.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.ok(!imports.some((i) => /actions/.test(i)), `imports ${imports.join(', ')}`);
  assert.match(page, /<form method="get"/);
  for (const f of [PAGE, FORM, TYPES]) {
    const t = code(read(f));
    assert.doesNotMatch(t, /\b(phone|email|receipt|token)\b/i, `${f}`);
  }
});

test('the Visits page is in the menu, and its audit action has a label (and is in the audit filter)', () => {
  assert.match(read('app/(portal)/layout.tsx'), /\{ href: '\/pass-visits', label: 'Pass visits', icon: '\w+', group: 'Passes' \}/);
  assert.match(read('lib/reports-types.ts'), /PASS_VISIT_CLOSED: 'Pass visit closed by an admin',/);
});

test('every audit action in the database has a label, so each can be read and chosen in the audit filter', async () => {
  const { AUDIT_ACTION_LABELS } = await import('../lib/reports-types.ts');
  const schema = readFileSync(join(ROOT, '..', 'backend', 'prisma', 'schema.prisma'), 'utf8');
  const block = /enum AuditAction \{([\s\S]*?)\}/.exec(schema)?.[1] ?? '';
  const actions = [...block.matchAll(/^\s*([A-Z][A-Z_]+)\b/gm)].map((m) => m[1]);
  assert.ok(actions.length >= 26, `${actions.length} actions read from the schema`);
  const missing = actions.filter((a) => !AUDIT_ACTION_LABELS[a]);
  assert.deepEqual(missing, [], `no label: ${missing.join(', ')}`);
  const unknown = Object.keys(AUDIT_ACTION_LABELS).filter((a) => !actions.includes(a));
  assert.deepEqual(unknown, [], `a label for an action the database does not have: ${unknown.join(', ')}`);
  const labels = Object.values(AUDIT_ACTION_LABELS);
  assert.equal(new Set(labels).size, labels.length, 'every label is different');
});
