import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { QUIET_ZONE, qrDrawing } from '../lib/qr.ts';
import { receiptResponse } from '../lib/receipt-route.ts';
import { RECEIPT_MAX_BYTES, isId, monthsLabel, parseAllowedMonths, passFilter, sizeLabel, sniffReceipt } from '../lib/passes-types.ts';

/** PASS-1: the portal's pass helpers, the receipt download's guards and the in-page QR. */

const PASS = '3f6c1d2e-8a4b-4c5d-9e6f-0a1b2c3d4e5f';
const ADMIN = 'access-cookie';
const BACKEND = 'http://backend.test';

test('the receipt image type is decided by the leading bytes, as the backend does', () => {
  assert.equal(sniffReceipt(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1])), 'image/jpeg');
  assert.equal(sniffReceipt(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(sniffReceipt(new TextEncoder().encode('<svg onload=alert(1)>')), null);
  assert.equal(sniffReceipt(new TextEncoder().encode('%PDF-1.7')), null);
  assert.equal(sniffReceipt(Uint8Array.from([0x47, 0x49, 0x46, 0x38])), null, 'GIF is refused');
  assert.equal(sniffReceipt(new Uint8Array(0)), null);
  assert.equal(RECEIPT_MAX_BYTES, 5 * 1024 * 1024);
});

test('durations are whole months 1 to 24, distinct, sorted', () => {
  assert.deepEqual(parseAllowedMonths('12, 1, 6,3'), [1, 3, 6, 12]);
  assert.deepEqual(parseAllowedMonths('1 3'), [1, 3]);
  for (const bad of ['', '0', '25', '1, 1', '1.5', 'a', '-1', '100']) assert.equal(parseAllowedMonths(bad), null, bad);
  assert.equal(monthsLabel(1), '1 month');
  assert.equal(monthsLabel(12), '12 months');
});

test('the list filter is one of the plan\'s, else all; ids are UUIDs only', () => {
  assert.equal(passFilter('expiring'), 'expiring');
  assert.equal(passFilter(['sticker', 'x']), 'sticker');
  assert.equal(passFilter('drop table'), 'all');
  assert.equal(passFilter(undefined), 'all');
  assert.equal(isId(PASS), true);
  for (const bad of ['', '1', `${PASS}x`, '../admin/users', `${PASS}/../x`]) assert.equal(isId(bad), false, bad);
  assert.equal(sizeLabel(300 * 1024), '300 KB');
  assert.equal(sizeLabel(5_300_000), '5.1 MB');
});

function backend(answer: Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer;
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('receipt download: no admin session is 401 and a bad id is 404, the backend never called', async () => {
  const b = backend(new Response(png, { headers: { 'Content-Type': 'image/png' } }));
  assert.equal((await receiptResponse(PASS, undefined, b.fetchFn, BACKEND)).status, 401);
  assert.equal((await receiptResponse('../users', ADMIN, b.fetchFn, BACKEND)).status, 404);
  assert.equal(b.calls.length, 0);
});

test('receipt download: the image passes byte for byte, ALWAYS as an attachment, nosniff, no-store, nothing may run', async () => {
  const b = backend(
    new Response(png, { headers: { 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="receipt-ABC123.png"', 'Set-Cookie': 'x=1' } }),
  );
  const res = await receiptResponse(PASS, ADMIN, b.fetchFn, BACKEND);
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), png);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="receipt-ABC123.png"', 'an inline answer is still a download');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.equal(res.headers.get('set-cookie'), null, 'no other backend header passes');
  assert.equal(b.calls[0].url, `${BACKEND}/admin/passes/${PASS}/receipt`);
  assert.equal((b.calls[0].init.headers as Record<string, string>).Authorization, `Bearer ${ADMIN}`);

  const named = backend(new Response(png, { headers: { 'Content-Type': 'image/jpeg', 'Content-Disposition': 'attachment; filename="receipt-ABC123.jpg"' } }));
  const ok = await receiptResponse(PASS, ADMIN, named.fetchFn, BACKEND);
  assert.equal(ok.headers.get('content-disposition'), 'attachment; filename="receipt-ABC123.jpg"');
});

test('receipt download: anything but JPEG or PNG from the backend is refused (502), and a refusal keeps the backend\'s words', async () => {
  for (const type of ['text/html', 'image/svg+xml', 'application/pdf', '']) {
    const b = backend(new Response('<script>alert(1)</script>', { headers: type ? { 'Content-Type': type } : {} }));
    const res = await receiptResponse(PASS, ADMIN, b.fetchFn, BACKEND);
    assert.equal(res.status, 502, type);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  }
  const missing = backend(new Response(JSON.stringify({ message: 'This pass has no receipt' }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
  const res = await receiptResponse(PASS, ADMIN, missing.fetchFn, BACKEND);
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'This pass has no receipt\n');
  const down = (async () => {
    throw new Error('ECONNREFUSED');
  }) as unknown as typeof fetch;
  assert.equal((await receiptResponse(PASS, ADMIN, down, BACKEND)).status, 502);
});

test('the sticker QR is drawn in the page: a square path with a 4-module quiet zone, the same for the same token', () => {
  const token = randomBytes(32).toString('base64url');
  assert.equal(token.length, 43);
  const a = qrDrawing(token);
  const b = qrDrawing(token);
  assert.deepEqual(a, b);
  // 43 bytes at level Q fit version 4: 33 modules.
  assert.equal(a.modules, 33);
  assert.equal(a.size, 33 + 2 * QUIET_ZONE);
  assert.match(a.path, /^(M\d+ \d+h1v1h-1z)+$/);
  // Every square lies inside the code, none in the quiet zone.
  for (const m of a.path.matchAll(/M(\d+) (\d+)/g)) {
    const [x, y] = [Number(m[1]), Number(m[2])];
    assert.ok(x >= QUIET_ZONE && y >= QUIET_ZONE && x < QUIET_ZONE + a.modules && y < QUIET_ZONE + a.modules, `${x},${y}`);
  }
  // The top-left finder pattern: a dark 7x7 ring around a light ring around a dark 3x3 centre.
  const dark = new Set([...a.path.matchAll(/M(\d+) (\d+)/g)].map((m) => `${Number(m[1]) - QUIET_ZONE},${Number(m[2]) - QUIET_ZONE}`));
  for (let i = 0; i < 7; i++) for (const [x, y] of [[i, 0], [i, 6], [0, i], [6, i]]) assert.ok(dark.has(`${x},${y}`), `finder ring ${x},${y}`);
  for (let i = 1; i < 6; i++) for (const [x, y] of [[i, 1], [i, 5], [1, i], [5, i]]) assert.ok(!dark.has(`${x},${y}`), `finder gap ${x},${y}`);
  for (let x = 2; x < 5; x++) for (let y = 2; y < 5; y++) assert.ok(dark.has(`${x},${y}`), `finder centre ${x},${y}`);
  assert.notEqual(qrDrawing(randomBytes(32).toString('base64url')).path, a.path, 'another token, another code');
});
