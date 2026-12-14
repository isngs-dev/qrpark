import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { qrDrawing } from '../lib/qr.ts';
import {
  DESK_RELOAD_TEXT,
  DESK_STOP_WARNING,
  PASS_FILTERS,
  deskCheckoutLive,
  deskPayLink,
  gatewayLabel,
  passFilter,
  shouldPoll,
} from '../lib/passes-types.ts';
import { AUDIT_ACTION_LABELS } from '../lib/reports-types.ts';
import { MONO_CHAR_EM, STICKER_TEXT_WIDTH_MM, TEXT_MIN_MM, stickerNameLine, stickerVehicleLine } from '../lib/sticker-layout.ts';

/** PASS-2c: the portal's desk payment, list, Back and sticker rules (S1..S4, P1..P4, B1, L1). */

const ROOT = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const width = (line: { text: string; sizeMm: number }) => [...line.text].length * MONO_CHAR_EM * line.sizeMm;

test('S1 the sticker: ONE line "vehicle type · plate" under the name; short lines at the old plate size', () => {
  const short = stickerVehicleLine('Bike', 'TEST 002');
  assert.deepEqual(short, { text: 'Bike · TEST 002', sizeMm: 7 });
  const car = stickerVehicleLine('Car', 'ABC 123 XY');
  assert.equal(car.text, 'Car · ABC 123 XY');
  assert.ok(width(car) <= STICKER_TEXT_WIDTH_MM);
});

test('S2 a long vehicle type shrinks the line, then is shortened with "…" at 3.2 mm; the plate is NEVER cut and the line always fits', () => {
  const longer = stickerVehicleLine('Commercial bus', 'LAG-123-XYZ');
  assert.equal(longer.text, 'Commercial bus · LAG-123-XYZ');
  assert.ok(longer.sizeMm < 7 && longer.sizeMm >= TEXT_MIN_MM, String(longer.sizeMm));
  const huge = stickerVehicleLine('Articulated lorry with a forty-foot trailer and a long description', 'KJA 4567 ABJ');
  assert.equal(huge.sizeMm, TEXT_MIN_MM);
  assert.ok(huge.text.endsWith(' · KJA 4567 ABJ'), huge.text);
  assert.ok(huge.text.includes('…'));
  assert.ok(huge.text.startsWith('Articulated'));
  for (const [type, plate] of [
    ['Bike', 'A'],
    ['Tricycle (Keke)', 'ABJ 999 ZZ'],
    ['x'.repeat(200), 'PLATE-WITH-15CH'],
    ['', 'TEST 002'],
  ]) {
    const line = stickerVehicleLine(type, plate);
    assert.ok(line.text.includes(plate), `plate whole: ${line.text}`);
    assert.ok(width(line) <= STICKER_TEXT_WIDTH_MM + 1e-9, `fits: ${line.text} at ${line.sizeMm}`);
    assert.ok(line.sizeMm >= TEXT_MIN_MM);
  }
});

test('S3 the name shrinks to fit one line, then wraps (never cut)', () => {
  assert.deepEqual(stickerNameLine('Ada Obi'), { text: 'Ada Obi', sizeMm: 4.6, wraps: false });
  const long = stickerNameLine('Chukwuemeka Oluwaseun Adebayo-Okonkwo Nwachukwu Ibrahim');
  assert.equal(long.text, 'Chukwuemeka Oluwaseun Adebayo-Okonkwo Nwachukwu Ibrahim');
  assert.ok(long.sizeMm >= TEXT_MIN_MM);
  const longest = stickerNameLine('A'.repeat(120));
  assert.equal(longest.wraps, true);
  assert.equal(longest.text.length, 120);
});

test('S4 the QR content does not change: the token alone, drawn exactly as at cefa0eb (golden path for a fixed token)', () => {
  const d = qrDrawing('Zm9vYmFyLXRlc3QtdG9rZW4tUEFTUy0yYy1nb2xkZW4');
  assert.equal(d.size, 41);
  assert.equal(createHash('sha256').update(d.path).digest('hex'), 'a6f5c0d0ca018f6bbac8b427616d89f3fcb61bbd20ab2d36c44055f775655552');
  const face = read('app/(portal)/passes/[id]/sticker/sticker-printer.tsx');
  assert.match(face, /const qr = qrDrawing\(sticker\.token\);/);
  assert.match(face, /stickerVehicleLine\(sticker\.vehicleCategory, sticker\.plate\)/);
  assert.match(face, /src="\/gsd-logo\.png"/);
  assert.match(face, /src="\/aic-logo\.png"/);
  assert.match(face, /w-\[96mm\]/);
  assert.match(face, /h-\[70mm\] w-\[70mm\]/);
});

test('P1 the desk QR holds the pay page with the token in its # fragment, never in the path or a query', () => {
  const link = deskPayLink('https://api.example.test/pay', 'tok_ABC-123');
  assert.equal(link, 'https://api.example.test/pay#tok_ABC-123');
  const url = new URL(link);
  assert.equal(url.pathname, '/pay');
  assert.equal(url.search, '');
  assert.equal(url.hash, '#tok_ABC-123');
});

test('P2 the page refreshes itself only while it may still be paid: stops on PAID, when the payment ended, after 45 minutes (the backend\'s clock), and while the tab is hidden', () => {
  const base = { paid: false, pending: true, checkoutExpired: false, hidden: false };
  assert.equal(shouldPoll(base), true);
  assert.equal(shouldPoll({ ...base, paid: true }), false);
  assert.equal(shouldPoll({ ...base, pending: false }), false);
  assert.equal(shouldPoll({ ...base, hidden: true }), false);
  assert.equal(shouldPoll({ ...base, checkoutExpired: true }), false);
  assert.match(read('app/(portal)/passes/[id]/desk-pay.tsx'), /checkoutExpired: online\?\.checkoutExpired \?\? false/);
});

test('P5 right after Pay now the QR is shown: the page still has the props from before (no checkout known), and that is not "ended"; it ends on PAID, or when the backend stops showing the checkout it showed', () => {
  // Pay now answered; the refreshed page has not arrived yet.
  assert.equal(deskCheckoutLive({ paid: false, onlineNow: false, seenOnline: false }), true);
  // The refreshed page shows the checkout.
  assert.equal(deskCheckoutLive({ paid: false, onlineNow: true, seenOnline: true }), true);
  // It was shown, and no longer is: ended (stopped, abandoned, or failed).
  assert.equal(deskCheckoutLive({ paid: false, onlineNow: false, seenOnline: true }), false);
  // Paid: never live, whatever else the page says.
  assert.equal(deskCheckoutLive({ paid: true, onlineNow: true, seenOnline: true }), false);
  assert.equal(deskCheckoutLive({ paid: true, onlineNow: false, seenOnline: false }), false);
  // The panel decides with it, and remembers that the checkout was shown.
  const src = read('app/(portal)/passes/[id]/desk-pay.tsx');
  assert.match(src, /deskCheckoutLive\(\{ paid: paid !== null, onlineNow: online !== null && samePeriod, seenOnline \}\)/);
  assert.match(src, /setSeenOnline\(true\)/);
});

test('P3 the desk panel keeps the token in memory only: no storage, cookie, URL, log; the checkout opens with noopener noreferrer; the refresh only reads', () => {
  const panel = read('app/(portal)/passes/[id]/desk-pay.tsx');
  for (const banned of ['localStorage', 'sessionStorage', 'document.cookie', 'console.', 'history.pushState', 'history.replaceState', 'searchParams', '?token']) {
    assert.ok(!panel.includes(banned), banned);
  }
  assert.match(panel, /rel="noopener noreferrer"/);
  assert.match(panel, /router\.refresh\(\)/);
  assert.match(panel, /qrDrawing\(deskPayLink\(shown\.payUrl, shown\.token\)\)/);
  const actions = read('lib/passes-actions.ts');
  assert.match(actions, /export async function payNow\(/);
  assert.ok(!/console\./.test(actions));
});

test('P4 the words: Stop asks first and warns of a refund in the gateway\'s dashboard; after a reload the QR cannot be shown again, and what to do', () => {
  assert.match(DESK_STOP_WARNING, /Money may still arrive/);
  assert.match(DESK_STOP_WARNING, /refunded in the gateway's dashboard/);
  assert.match(DESK_RELOAD_TEXT, /cannot be shown again/);
  assert.match(DESK_RELOAD_TEXT, /exists only once/);
  assert.match(DESK_RELOAD_TEXT, /Stop this checkout, then Pay now again/);
  const panel = read('app/(portal)/passes/[id]/desk-pay.tsx');
  assert.match(panel, /setConfirmStop\(true\)/, 'the first click only asks');
  assert.match(panel, /\{DESK_STOP_WARNING\}/);
  assert.match(panel, /\{DESK_RELOAD_TEXT\}/);
  assert.match(panel, /Not available on this server now: \{deskPay\.reason\}/, 'pay now hidden, with the reason');
  assert.equal(gatewayLabel('PAYSTACK'), 'Paystack');
  assert.equal(gatewayLabel('MONNIFY'), 'Monnify');
});

test('L1 the list: "All" hides cancelled passes; "Cancelled" and "Everything" show them; the audit log names every new action', () => {
  assert.equal(PASS_FILTERS.find((f) => f.value === 'all')?.label, 'All (not cancelled)');
  assert.equal(passFilter('everything'), 'everything');
  assert.equal(passFilter('cancelled'), 'cancelled');
  assert.equal(AUDIT_ACTION_LABELS.PASS_DESK_PAY_OPENED, 'Pass paid at the desk: checkout opened');
  assert.equal(AUDIT_ACTION_LABELS.PASS_DESK_PAY_STOPPED, 'Pass checkout stopped by an admin');
  assert.equal(AUDIT_ACTION_LABELS.PASS_PAYMENT_CHECK_ASKED, 'Pass payment checked with the gateway');
  assert.equal(AUDIT_ACTION_LABELS.MAIL_TEST_SENT, 'Test email');
});

test('B1 a Back button on the pass page, the sticker page, the new-pass page and the ticket page', () => {
  for (const page of ['passes/[id]/page.tsx', 'passes/[id]/sticker/page.tsx', 'passes/new/page.tsx', 'transactions/[id]/page.tsx']) {
    assert.match(read(`app/(portal)/${page}`), /<BackLink fallback=/, page);
  }
  assert.match(read('app/(portal)/back-link.tsx'), /router\.back\(\)/);
});
