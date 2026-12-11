import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootTestApp, call, type TestApp } from '../test-support/app';
import { monnifyAnswer } from '../test-support/monnify';
import { as, ensureCategory, newKey } from '../test-support/tickets';
import { SettlementService } from '../payments/settlement.service';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { PassesService } from './passes.service';

/**
 * PASS-1: passes in the Admin Portal, through the real app over HTTP (Monnify
 * and Paystack faked, no network; receipts on a temporary RECEIPTS_DIR).
 * Each test names the rule or the review condition it proves; its
 * fail-when-removed run is in .evidence/PASS-1.txt.
 */

let t: TestApp;
let passes: PassesService;
let settlement: SettlementService;
let jobs: ReconciliationService;
let vehicleCategoryId: string;
const cc: Record<'SHOP' | 'TAXI' | 'REGULAR', string> = { SHOP: '', TAXI: '', REGULAR: '' };
const receiptsDir = mkdtempSync(join(tmpdir(), 'qrpark-receipts-'));
const savedDir = process.env.RECEIPTS_DIR;

// The smallest valid PNG and JPEG headers (the type is decided by these bytes).
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(200)]);

before(async () => {
  process.env.RECEIPTS_DIR = receiptsDir;
  t = await bootTestApp({ captureLogs: true });
  passes = t.app.get(PassesService);
  settlement = t.app.get(SettlementService);
  jobs = t.app.get(ReconciliationService);
  vehicleCategoryId = (await ensureCategory(t)).id;
  const mk = async (code: string, name: string, allowedMonths: number[], receiptRequired: boolean) => {
    const res = await admin('POST', '/admin/customer-categories', { code, name, allowedMonths, receiptRequired });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  };
  cc.SHOP = await mk('SHOP_OWNER', 'Shop owner', [12], true);
  cc.TAXI = await mk('TAXI', 'Taxi driver', [1], false);
  cc.REGULAR = await mk('REGULAR', 'Regular user', [1, 3, 6, 12], false);
});
after(async () => {
  await t?.close();
  rmSync(receiptsDir, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.RECEIPTS_DIR;
  else process.env.RECEIPTS_DIR = savedDir;
});

const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);

let plateSeq = 0;
function plate(): string {
  plateSeq += 1;
  return `T${randomBytes(2).toString('hex').toUpperCase()} ${plateSeq}`;
}

async function newPass(o: Partial<{ plate: string; customerCategoryId: string; months: number; amountKobo: number; receiptFileId: string }> = {}) {
  return admin('POST', '/admin/passes', {
    holderName: 'Ada Obi',
    phone: '+234 801 234 5678',
    email: 'Ada@Example.com',
    plate: o.plate ?? plate(),
    vehicleCategoryId,
    customerCategoryId: o.customerCategoryId ?? cc.REGULAR,
    months: o.months ?? 1,
    amountKobo: 'amountKobo' in o ? o.amountKobo : 1_500_000,
    ...(o.receiptFileId ? { receiptFileId: o.receiptFileId } : {}),
  });
}

async function cash(passId: string, periodId: string, key = newKey(), userId = t.users.admin.id) {
  return as(t, userId, 'POST', `/admin/passes/${passId}/periods/${periodId}/cash`, { idempotencyKey: key });
}

/** A paid pass: created, cash confirmed. */
async function paidPass(o: Parameters<typeof newPass>[0] = {}) {
  const created = await newPass(o);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const paid = await cash(created.body.id, created.body.awaitingPayment.periodId);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  return paid.body.pass;
}

async function upload(bytes: Buffer, contentType = 'image/png', userId = t.users.admin.id) {
  const res = await fetch(`${t.url}/admin/pass-receipts`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await t.accessToken(userId)}`, 'content-type': contentType },
    body: bytes,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/**
 * A pass payment written as PASS-2's link writes it: ONLINE, Monnify, PENDING, by the admin.
 * PASS-2: a pass payment that is not cash comes from a link (payment_pass_link_check), so a
 * link is made for it first (any live one of the period replaced).
 */
async function onlinePayment(periodId: string, amountKobo: number, status: 'PENDING' | 'ABANDONED' | 'FAILED' = 'PENDING') {
  await t.prisma.$executeRaw`
    UPDATE pass_pay_link SET revoked_at = now(), revoked_by = ${t.users.admin.id}::uuid, revoked_reason = 'REPLACED'
     WHERE pass_period_id = ${periodId}::uuid AND revoked_at IS NULL AND used_at IS NULL`;
  const link = await t.prisma.passPayLink.create({
    data: { siteId: t.siteId, passPeriodId: periodId, tokenHash: randomBytes(32).toString('hex'), createdById: t.users.admin.id },
  });
  return t.prisma.payment.create({
    data: {
      siteId: t.siteId,
      passPeriodId: periodId,
      passPayLinkId: link.id,
      amountKobo,
      method: 'ONLINE',
      provider: 'MONNIFY',
      status,
      reference: `QRP_${randomBytes(12).toString('hex')}`,
      idempotencyKey: newKey(),
      operatorId: t.users.admin.id,
      deviceRef: 'admin-portal',
    },
  });
}

async function audits(action: string, targetId?: string) {
  return t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: action as never, ...(targetId ? { targetId } : {}) } });
}

// -------------------------------------------------------- customer categories

test('customer categories: admin only, durations checked, audited', async () => {
  const booth = await as(t, t.users.booth.id, 'GET', '/admin/customer-categories');
  assert.equal(booth.status, 403);
  const list = await admin('GET', '/admin/customer-categories');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.find((c: { code: string }) => c.code === 'REGULAR').allowedMonths, [1, 3, 6, 12]);
  for (const allowedMonths of [[], [0], [25], [1, 1], [1.5]]) {
    const bad = await admin('POST', '/admin/customer-categories', { code: 'BAD', name: 'Bad', allowedMonths, receiptRequired: false });
    assert.equal(bad.status, 400, JSON.stringify(allowedMonths));
  }
  const created = await audits('CUSTOMER_CATEGORY_CREATED', cc.REGULAR);
  assert.equal(created.length, 1);
  assert.equal(created[0].actorId, t.users.admin.id);
  assert.equal((created[0].detail as Record<string, unknown>).allowedMonths, '1, 3, 6, 12');
  const dup = await admin('POST', '/admin/customer-categories', { code: 'TAXI', name: 'Again', allowedMonths: [1], receiptRequired: false });
  assert.equal(dup.status, 409);
});

// ----------------------------------------------------------------- receipts

test('condition 4: a receipt is JPEG or PNG decided by its LEADING BYTES, never the declared type', async () => {
  const png = await upload(PNG, 'image/jpeg');
  assert.equal(png.status, 201, JSON.stringify(png.body));
  assert.equal(png.body.contentType, 'image/png');
  const jpeg = await upload(JPEG, 'application/octet-stream');
  assert.equal(jpeg.status, 201);
  assert.equal(jpeg.body.contentType, 'image/jpeg');
  for (const bytes of [
    Buffer.from('GIF89a........'),
    Buffer.from('%PDF-1.7 ......'),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]), // a PNG cut short
  ]) {
    const res = await upload(bytes, 'image/png');
    assert.equal(res.status, 400, bytes.subarray(0, 6).toString('latin1'));
  }
  const audit = await audits('PASS_RECEIPT_UPLOADED', png.body.id);
  assert.deepEqual(audit[0].detail, { contentType: 'image/png', sizeBytes: PNG.length });
});

test('condition 4: a receipt is at most 5 MB (413), and a non-admin cannot upload (403)', async () => {
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const res = await upload(big);
  assert.equal(res.status, 413);
  const exact = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 - PNG.length)]);
  assert.equal((await upload(exact)).status, 201);
  assert.equal((await upload(PNG, 'image/png', t.users.booth.id)).status, 403);
});

test('P3 a shop owner pass needs a receipt; P4 the receipt is served to admins only, as a download, nosniff, the ORIGINAL bytes, every view audited', async () => {
  const without = await newPass({ customerCategoryId: cc.SHOP, months: 12 });
  assert.equal(without.status, 400);
  assert.match(without.body.message, /upload the receipt/);

  const file = await upload(JPEG);
  const created = await newPass({ customerCategoryId: cc.SHOP, months: 12, receiptFileId: file.body.id });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.hasReceipt, true);
  // The same receipt cannot be attached to a second pass.
  const again = await newPass({ customerCategoryId: cc.SHOP, months: 12, receiptFileId: file.body.id });
  assert.equal(again.status, 409);

  const url = `${t.url}/admin/passes/${created.body.id}/receipt`;
  const booth = await fetch(url, { headers: { authorization: `Bearer ${await t.accessToken(t.users.booth.id)}` } });
  assert.equal(booth.status, 403);
  const res = await fetch(url, { headers: { authorization: `Bearer ${await t.accessToken(t.users.admin.id)}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="receipt-[A-Z0-9]+\.jpg"$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(JPEG), 'the original bytes come back');
  const viewed = await audits('PASS_RECEIPT_VIEWED', created.body.id);
  assert.equal(viewed.length, 1);
  assert.equal(viewed[0].actorId, t.users.admin.id);
});

test('a damaged receipt file is never served (its SHA-256 is checked on every read)', async () => {
  const file = await upload(PNG);
  const created = await newPass({ customerCategoryId: cc.SHOP, months: 12, receiptFileId: file.body.id });
  writeFileSync(join(receiptsDir, file.body.id), Buffer.concat([PNG, Buffer.from('x')]));
  const res = await admin('GET', `/admin/passes/${created.body.id}/receipt`);
  assert.equal(res.status, 500);
  assert.match(res.body.message, /damaged/);
});

// ------------------------------------------------------------------- create

test('P1 one pass per plate: "abc-123" after "ABC 123" is 409, the plate typed either way', async () => {
  const base = `Q${randomBytes(2).toString('hex').toUpperCase()}`;
  const first = await newPass({ plate: `${base} 123` });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.plate, `${base} 123`);
  assert.equal(first.body.state, 'UNPAID');
  const second = await newPass({ plate: `${base.toLowerCase()}-123` });
  assert.equal(second.status, 409);
  assert.match(second.body.message, /already has a pass/);
});

test('P1 two creates for one plate at the same moment: exactly one pass', async () => {
  const p = plate();
  const results = await Promise.all([newPass({ plate: p }), newPass({ plate: p.toLowerCase() }), newPass({ plate: p.replace(' ', '-') })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal(await t.prisma.pass.count({ where: { siteId: t.siteId, plateNorm: p.replace(/[^A-Z0-9]/gi, '').toUpperCase() } }), 1);
});

test('P2 cancelling an unpaid pass (with a reason) frees the plate; the reason is audited', async () => {
  const p = plate();
  const first = await newPass({ plate: p });
  const noReason = await admin('POST', `/admin/passes/${first.body.id}/cancel`, { reason: '  ' });
  assert.equal(noReason.status, 400);
  const cancelled = await admin('POST', `/admin/passes/${first.body.id}/cancel`, { reason: 'Wrong plate typed' });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.state, 'CANCELLED');
  assert.equal((await newPass({ plate: p })).status, 201);
  const audit = await audits('PASS_CANCELLED', first.body.id);
  assert.deepEqual(audit[0].detail, { plate: p, reason: 'Wrong plate typed' });
});

test('P5 the amount is a positive whole number of kobo', async () => {
  for (const amountKobo of [0, -1, 1.5, '1000', 2_147_483_648, null]) {
    const res = await newPass({ amountKobo: amountKobo as number });
    assert.equal(res.status, 400, `amountKobo ${JSON.stringify(amountKobo)}`);
  }
});

test('P6 the minimum amount applies when on and not when off', async () => {
  const set = (passMinAmountKobo: number | null) => admin('PATCH', '/admin/settings', { passMinAmountKobo });
  try {
    assert.equal((await set(1_000_000)).status, 200);
    const below = await newPass({ amountKobo: 999_999 });
    assert.equal(below.status, 400);
    assert.match(below.body.message, /below the pass minimum/);
    assert.equal((await newPass({ amountKobo: 1_000_000 })).status, 201);
  } finally {
    assert.equal((await set(null)).status, 200);
  }
  assert.equal((await newPass({ amountKobo: 1 })).status, 201);
});

test('the duration must be one the customer category allows', async () => {
  const res = await newPass({ customerCategoryId: cc.TAXI, months: 3 });
  assert.equal(res.status, 400);
  assert.match(res.body.message, /must be one of 1 months/);
});

test('P7, P8 the amount can change until a payment exists, each change audited with the admin', async () => {
  const created = await newPass({ amountKobo: 1_000_000 });
  const periodId = created.body.awaitingPayment.periodId;
  const changed = await admin('PATCH', `/admin/passes/${created.body.id}/periods/${periodId}`, { amountKobo: 1_200_000 });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.awaitingPayment.amountKobo, 1_200_000);
  const set = await audits('PASS_AMOUNT_SET', periodId);
  assert.equal(set.length, 2);
  assert.ok(set.every((a) => a.actorId === t.users.admin.id));
  assert.ok(set.some((a) => JSON.stringify(a.detail).includes('"from":1000000') && JSON.stringify(a.detail).includes('"to":1200000')));
  // A payment exists (an abandoned link): frozen.
  await onlinePayment(periodId, 1_200_000, 'ABANDONED');
  const frozen = await admin('PATCH', `/admin/passes/${created.body.id}/periods/${periodId}`, { amountKobo: 1_300_000 });
  assert.equal(frozen.status, 409);
  assert.match(frozen.body.message, /frozen/);
});

// --------------------------------------------------------------------- cash

test('admin cash: the period becomes PAID from today (Lagos, database clock), a QR is issued, audited', async () => {
  const created = await newPass({ months: 3 });
  assert.equal(created.body.sticker, null, 'no QR before payment');
  const paid = await cash(created.body.id, created.body.awaitingPayment.periodId);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  const view = paid.body.pass;
  const [{ today, end }] = await t.prisma.$queryRaw<Array<{ today: string; end: string }>>`
    SELECT lagos_today()::text AS today, pass_period_end(lagos_today(), 3)::text AS "end"`;
  assert.equal(view.state, 'ACTIVE');
  assert.deepEqual([view.periods[0].startDate, view.periods[0].endDate], [today, end]);
  assert.equal(view.validUntil, end);
  assert.deepEqual(view.sticker, { printed: false, printCount: 0, firstPrintedAt: null });
  const payment = await t.prisma.payment.findFirstOrThrow({ where: { passPeriodId: view.periods[0].id } });
  assert.equal(payment.method, 'CASH');
  assert.equal(payment.status, 'SUCCESS');
  assert.equal(payment.gateId, null);
  assert.equal(payment.operatorId, t.users.admin.id);
  const audit = await audits('PASS_CASH_CONFIRMED', payment.id);
  assert.deepEqual(audit[0].detail, { plate: view.plate, periodSeq: 1, amountKobo: 1_500_000, startDate: today, endDate: end });
});

test('P10 a double click posts once: same key gives the same answer; two keys at once give one SUCCESS', async () => {
  const a = await newPass();
  const key = newKey();
  const [x, y] = await Promise.all([cash(a.body.id, a.body.awaitingPayment.periodId, key), cash(a.body.id, a.body.awaitingPayment.periodId, key)]);
  assert.deepEqual([x.status, y.status].sort(), [200, 201]);
  const b = await newPass();
  const two = await Promise.all([cash(b.body.id, b.body.awaitingPayment.periodId), cash(b.body.id, b.body.awaitingPayment.periodId)]);
  assert.deepEqual(two.map((r) => r.status).sort(), [201, 409]);
  for (const p of [a, b]) {
    assert.equal(await t.prisma.payment.count({ where: { passPeriodId: p.body.awaitingPayment.periodId, status: 'SUCCESS' } }), 1);
  }
});

test('P12 only an ADMIN confirms pass cash: a booth operator gets 403 and nothing is written', async () => {
  const p = await newPass();
  const res = await cash(p.body.id, p.body.awaitingPayment.periodId, newKey(), t.users.booth.id);
  assert.equal(res.status, 403);
  assert.equal(await t.prisma.payment.count({ where: { passPeriodId: p.body.awaitingPayment.periodId } }), 0);
});

test('P11 an admin with a PENDING pass link can still confirm cash for another pass', async () => {
  const a = await newPass();
  await onlinePayment(a.body.awaitingPayment.periodId, 1_500_000, 'PENDING');
  const b = await newPass();
  assert.equal((await cash(b.body.id, b.body.awaitingPayment.periodId)).status, 201);
  // Cash for the period with the PENDING link is refused while it is in progress.
  const same = await cash(a.body.id, a.body.awaitingPayment.periodId);
  assert.equal(same.status, 409);
  assert.match(same.body.message, /in progress/);
});

// ------------------------------------------------------- sticker and renewals

test('P20 the sticker is refused for an unpaid pass (409, no token in the answer); paid: the QR', async () => {
  const p = await newPass();
  const refused = await admin('POST', `/admin/passes/${p.body.id}/sticker`);
  assert.equal(refused.status, 409);
  assert.match(refused.body.message, /not paid/);
  assert.ok(!('token' in refused.body));
  assert.equal(await t.prisma.passToken.count({ where: { passId: p.body.id } }), 0);
  await cash(p.body.id, p.body.awaitingPayment.periodId);
  const sticker = await admin('POST', `/admin/passes/${p.body.id}/sticker`);
  assert.equal(sticker.status, 200, JSON.stringify(sticker.body));
  assert.match(sticker.body.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(sticker.body.printCount, 1);
  // The answer carrying the token is never stored by a browser or a proxy.
  const raw = await fetch(`${t.url}/admin/passes/${p.body.id}/sticker`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await t.accessToken(t.users.admin.id)}` },
  });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('cache-control'), 'no-store');
});

test('P21 a renewal and a reprint keep the SAME QR; one live token', async () => {
  const p = await paidPass();
  const first = await admin('POST', `/admin/passes/${p.id}/sticker`);
  const renewal = await admin('POST', `/admin/passes/${p.id}/renewals`, { months: 3, amountKobo: 4_000_000 });
  assert.equal(renewal.status, 201, JSON.stringify(renewal.body));
  assert.equal(renewal.body.awaitingPayment.seq, 2);
  // One renewal waiting at a time.
  assert.equal((await admin('POST', `/admin/passes/${p.id}/renewals`, { months: 1, amountKobo: 1 })).status, 409);
  const paid = await cash(p.id, renewal.body.awaitingPayment.periodId);
  assert.equal(paid.status, 201);
  // Early renewal (condition 2): starts the day after the first period ends.
  const [one, two] = paid.body.pass.periods;
  const [{ next }] = await t.prisma.$queryRaw<Array<{ next: string }>>`SELECT (${one.endDate}::date + 1)::text AS next`;
  assert.equal(two.startDate, next);
  const reprint = await admin('POST', `/admin/passes/${p.id}/sticker`);
  assert.equal(reprint.body.token, first.body.token);
  assert.equal(reprint.body.printCount, 2);
  assert.equal(await t.prisma.passToken.count({ where: { passId: p.id } }), 1);
});

test('a renewal before the first payment is refused, and on a cancelled pass', async () => {
  const p = await newPass();
  assert.equal((await admin('POST', `/admin/passes/${p.body.id}/renewals`, { months: 1, amountKobo: 100 })).status, 409);
  await admin('POST', `/admin/passes/${p.body.id}/cancel`, { reason: 'Duplicate' });
  assert.equal((await admin('POST', `/admin/passes/${p.body.id}/renewals`, { months: 1, amountKobo: 100 })).status, 409);
});

test('P22 the QR token is never in a log line or an audit row', async () => {
  const p = await paidPass();
  const sticker = await admin('POST', `/admin/passes/${p.id}/sticker`);
  await admin('POST', `/admin/passes/${p.id}/sticker`);
  await admin('GET', `/admin/passes/${p.id}`);
  await admin('GET', `/admin/passes?q=${encodeURIComponent(p.plate)}`);
  const token = sticker.body.token as string;
  assert.ok(token.length === 43);
  assert.ok(!t.logs.some((l) => l.includes(token)), 'a log line contains the token');
  const rows = await t.prisma.auditLog.findMany({ where: { siteId: t.siteId } });
  assert.ok(!rows.some((r) => JSON.stringify(r).includes(token)), 'an audit row contains the token');
  const view = await admin('GET', `/admin/passes/${p.id}`);
  assert.ok(!JSON.stringify(view.body).includes(token), 'the pass view shows the token');
});

test('no plate (or holder name, phone or email) in a server log line: create, receipt, cash, print, renewal, online settle', async () => {
  const from = t.logs.length;
  const shopPlate = `LOGP ${randomBytes(3).toString('hex').toUpperCase()}`;
  const receipt = await upload(PNG);
  const shop = await newPass({ plate: shopPlate, customerCategoryId: cc.SHOP, months: 12, receiptFileId: receipt.body.id });
  assert.equal(shop.status, 201, JSON.stringify(shop.body));
  assert.equal((await cash(shop.body.id, shop.body.awaitingPayment.periodId)).status, 201);
  assert.equal((await admin('POST', `/admin/passes/${shop.body.id}/sticker`)).status, 200);
  assert.equal((await admin('GET', `/admin/passes/${shop.body.id}/receipt`)).status, 200);
  const renewal = await admin('POST', `/admin/passes/${shop.body.id}/renewals`, { months: 12, amountKobo: 1_600_000 });
  assert.equal(renewal.status, 201, JSON.stringify(renewal.body));

  const onlinePlate = `LOGO ${randomBytes(3).toString('hex').toUpperCase()}`;
  const online = await newPass({ plate: onlinePlate });
  const payment = await onlinePayment(online.body.awaitingPayment.periodId, 1_500_000, 'PENDING');
  assert.equal(await settlement.settleSuccess(payment.reference, monnifyAnswer(payment.reference, 1_500_000).data!, 'verify', 'MONNIFY'), 'settled');

  const lines = t.logs.slice(from);
  assert.ok(lines.some((l) => l.includes(online.body.id)), 'the settle log names the pass by its id');
  for (const secret of [shopPlate, onlinePlate, 'Ada Obi', '801 234 5678', '+2348012345678', 'ada@example.com']) {
    const hit = lines.find((l) => l.toLowerCase().includes(secret.toLowerCase()));
    assert.equal(hit, undefined, `a log line contains personal data: ${secret}`);
  }
});

// -------------------------------------------------------------- condition 3

test('condition 3: cancel is allowed after an ABANDONED or FAILED link, refused while one is PENDING or after payment', async () => {
  for (const status of ['ABANDONED', 'FAILED'] as const) {
    const p = await newPass();
    await onlinePayment(p.body.awaitingPayment.periodId, 1_500_000, status);
    const res = await admin('POST', `/admin/passes/${p.body.id}/cancel`, { reason: 'Customer left' });
    assert.equal(res.status, 200, `${status}: ${JSON.stringify(res.body)}`);
  }
  const pending = await newPass();
  await onlinePayment(pending.body.awaitingPayment.periodId, 1_500_000, 'PENDING');
  const refused = await admin('POST', `/admin/passes/${pending.body.id}/cancel`, { reason: 'x' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.message.includes('in progress'), true);
  assert.equal(pending.body.canCancel, true);
  assert.equal((await admin('GET', `/admin/passes/${pending.body.id}`)).body.canCancel, false);
  const paid = await paidPass();
  assert.equal((await admin('POST', `/admin/passes/${paid.id}/cancel`, { reason: 'x' })).status, 409);
});

test('condition 3: a payment Monnify confirms for a pass cancelled meanwhile goes to the attention list, is never PAID, never lost', async () => {
  const p = await newPass();
  const periodId = p.body.awaitingPayment.periodId;
  const payment = await onlinePayment(periodId, 1_500_000, 'ABANDONED');
  assert.equal((await admin('POST', `/admin/passes/${p.body.id}/cancel`, { reason: 'Customer left' })).status, 200);

  const paidAnswer = monnifyAnswer(payment.reference, 1_500_000).data!;
  assert.equal(await settlement.settleSuccess(payment.reference, paidAnswer, 'verify', 'MONNIFY'), 'attention');
  assert.equal(await settlement.settleSuccess(payment.reference, paidAnswer, 'verify', 'MONNIFY'), 'attention', 'a second answer changes nothing');

  const after = await t.prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  assert.equal(after.status, 'ABANDONED');
  assert.equal(after.attentionReason, 'PASS_CANCELLED');
  assert.equal(after.attentionAmountPaidKobo, 1_500_000);
  const period = await t.prisma.passPeriod.findUniqueOrThrow({ where: { id: periodId } });
  assert.equal(period.status, 'UNPAID');
  assert.equal(await t.prisma.passToken.count({ where: { passId: p.body.id } }), 0);

  const list = await admin('GET', '/admin/payments/attention');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const items = (Array.isArray(list.body) ? list.body : list.body.items) as Array<Record<string, any>>;
  const row = items.find((x) => x.reference === payment.reference);
  assert.ok(row, 'the payment is on the attention list');
  assert.equal(row.pass.plate, p.body.plate);
  assert.equal(row.ticketNumber, null);
  assert.ok(t.logs.some((l) => l.includes('ATTENTION_PASS_CANCELLED') && l.includes(payment.reference)));
});

test('PASS-2 core: Monnify confirming a link payment makes the period PAID and issues the QR', async () => {
  const p = await newPass();
  const payment = await onlinePayment(p.body.awaitingPayment.periodId, 1_500_000, 'PENDING');
  const answer = monnifyAnswer(payment.reference, 1_500_000, { paymentMethod: 'ACCOUNT_TRANSFER' }).data!;
  assert.equal(await settlement.settleSuccess(payment.reference, answer, 'verify', 'MONNIFY'), 'settled');
  assert.equal(await settlement.settleSuccess(payment.reference, answer, 'verify', 'MONNIFY'), 'already');
  const view = (await admin('GET', `/admin/passes/${p.body.id}`)).body;
  assert.equal(view.state, 'ACTIVE');
  assert.equal(view.periods[0].paid.method, 'TRANSFER');
  assert.equal(await t.prisma.passToken.count({ where: { passId: p.body.id, revokedAt: null } }), 1);
});

// -------------------------------------------------------------- condition 5

test('condition 5, PASS-2: the sweep and the late check now verify pass link payments with Monnify (never Paystack)', async () => {
  const pending = await newPass();
  const ended = await newPass();
  const a = await onlinePayment(pending.body.awaitingPayment.periodId, 1_500_000, 'PENDING');
  const b = await onlinePayment(ended.body.awaitingPayment.periodId, 1_500_000, 'ABANDONED');
  // Old enough for the sweep; the ended one inside the late window.
  await t.prisma.$executeRaw`UPDATE payment SET created_at = now() - interval '20 minutes' WHERE id = ${a.id}::uuid`;
  for (const p of [a, b]) t.monnify.verifyAnswers.set(p.reference, monnifyAnswer(p.reference, 1_500_000));
  const paystackCalls = t.paystack.verifyCalls.length;

  await jobs.sweep();

  assert.equal(t.paystack.verifyCalls.length, paystackCalls, 'Paystack is never asked about a pass payment');
  assert.ok(t.monnify.verifyCalls.includes(a.reference) && t.monnify.verifyCalls.includes(b.reference));
  const rows = await t.prisma.payment.findMany({ where: { id: { in: [a.id, b.id] } } });
  assert.deepEqual(rows.map((r) => r.status), ['SUCCESS', 'SUCCESS']);
  for (const p of [pending, ended]) {
    assert.equal((await t.prisma.passPeriod.findUniqueOrThrow({ where: { id: p.body.awaitingPayment.periodId } })).status, 'PAID');
  }
  assert.ok(!t.logs.some((l) => l.includes('PASS_PAYMENT_IGNORED')));
});

// -------------------------------------------------------------------- finance

test('P23 Finance shows passes separately with a combined total; ticket booths and revenue unchanged', async () => {
  const before = (await admin('GET', '/admin/reports/finance')).body;
  const p = await paidPass({ amountKobo: 2_345_600 });
  const after = (await admin('GET', '/admin/reports/finance')).body;
  assert.deepEqual(after.total, before.total, 'ticket revenue unchanged by a pass payment');
  assert.deepEqual(after.byBooth, before.byBooth, 'no booth gets a pass payment');
  assert.equal(after.passes.cash.kobo - before.passes.cash.kobo, 2_345_600);
  assert.equal(after.combined.kobo, after.total.total.kobo + after.passes.total.kobo);
  const mine = after.passCashByAdmin.find((x: { admin: { label: string } }) => x.admin.label === 'admin');
  assert.ok(mine && mine.cash.kobo >= 2_345_600, JSON.stringify(after.passCashByAdmin));
  assert.ok(p.id);
});

// ------------------------------------------------------------------- list

test('the list filters by state and finds a plate typed any way; a non-admin gets 403', async () => {
  const unpaid = await newPass();
  const active = await paidPass();
  const find = async (state: string, q: string) => (await admin('GET', `/admin/passes?state=${state}&q=${encodeURIComponent(q)}`)).body as Array<{ id: string }>;
  assert.deepEqual((await find('unpaid', unpaid.body.plate.toLowerCase().replace(' ', '-'))).map((x) => x.id), [unpaid.body.id]);
  assert.deepEqual((await find('active', active.plate)).map((x) => x.id), [active.id]);
  assert.deepEqual((await find('sticker', active.plate)).map((x) => x.id), [active.id]);
  assert.deepEqual(await find('unpaid', active.plate), []);
  assert.equal((await as(t, t.users.booth.id, 'GET', '/admin/passes')).status, 403);
  assert.equal((await call(t, 'GET', '/admin/passes')).status, 401);
});
