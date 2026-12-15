import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootTestApp, type TestApp } from '../test-support/app';
import { monnifyAnswer } from '../test-support/monnify';
import { ensureCategory, as } from '../test-support/tickets';
import { installFakeMail, tokenIn, type FakeMail } from '../test-support/mail';
import { ReconciliationService } from '../jobs/reconciliation.service';
import { MailService, assertMailConfig, type MailMessage } from './mail.service';
import { SENDGRID_SEND_URL, SendGridTransport, sendGridBody } from './sendgrid';
import { isValidSendGridSignature, sendGridPublicKey } from './sendgrid-events';
import { RECEIPT_ATTEMPTS, RECEIPT_BACKOFF_MS, ReceiptMailService } from './receipt-mail.service';
import { envFileOptions, isTestRun } from '../config/test-run';

/**
 * PASS-2b: real mail through SendGrid (faked: no network), the receipt email
 * through the "mail" queue, SendGrid's signed events, and rule 7 (no real key
 * and no backend/.env in a test). Each test names the plan rule it proves
 * (P10, P16, P17, P18 ...); fail-when-removed runs: .evidence/PASS-2b.txt.
 */

// Rule 7, checked BEFORE the app boots: what the harness handed this process.
const handedIn = {
  sendgrid: process.env.SENDGRID_API_KEY,
  monnifyKey: process.env.MONNIFY_API_KEY,
  monnifySecret: process.env.MONNIFY_SECRET_KEY,
  monnifyContract: process.env.MONNIFY_CONTRACT_CODE,
  paystack: process.env.PAYSTACK_SECRET_KEY,
};

let t: TestApp;
let mail: FakeMail;
let receipts: ReceiptMailService;
let jobs: ReconciliationService;
let vehicleCategoryId: string;
let regularId: string;
let eventKey: KeyObject;
const savedEventKey = process.env.SENDGRID_EVENT_PUBLIC_KEY;
const savedProvider = process.env.PAYMENT_PROVIDER;

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  mail = installFakeMail(t.app);
  receipts = t.app.get(ReceiptMailService);
  receipts.backoffMs = 20;
  jobs = t.app.get(ReconciliationService);
  vehicleCategoryId = (await ensureCategory(t)).id;
  const res = await admin('POST', '/admin/customer-categories', { code: 'MAILT', name: 'Mail test user', allowedMonths: [1, 3], receiptRequired: false });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  regularId = res.body.id;
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { receiptOrgName: 'Garki Market Parking', receiptContactLine: 'Office: Gate 2' } });
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  eventKey = pair.privateKey;
  process.env.SENDGRID_EVENT_PUBLIC_KEY = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  // PASS-2c: a pass payment follows PAYMENT_PROVIDER; these receipts are for Monnify-paid periods (as in PASS-2b).
  // Set after boot: start-up with monnify would need Monnify's settings.
  process.env.PAYMENT_PROVIDER = 'monnify';
});
after(async () => {
  await receipts?.onModuleDestroy();
  await t?.close();
  if (savedEventKey === undefined) delete process.env.SENDGRID_EVENT_PUBLIC_KEY;
  else process.env.SENDGRID_EVENT_PUBLIC_KEY = savedEventKey;
  if (savedProvider === undefined) delete process.env.PAYMENT_PROVIDER;
  else process.env.PAYMENT_PROVIDER = savedProvider;
});
beforeEach(() => {
  mail.answer = () => ({ ok: true, messageId: `fake-${mail.sent.length}` });
  t.monnify.configured = true;
  t.monnify.verifyAnswers.clear();
});

const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);
let plateSeq = 0;
const plate = () => `ML${randomBytes(2).toString('hex').toUpperCase()} ${++plateSeq}`;
const someIp = () => `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${randomBytes(1)[0] || 1}`;

/** A pass paid online by CARD through its link (fake Monnify): returns the payment and its receipt row. */
async function paidOnline(o: { email?: string; method?: 'CARD' | 'ACCOUNT_TRANSFER' } = {}) {
  const res = await admin('POST', '/admin/passes', {
    holderName: 'Bola Ade', phone: '+234 801 234 5678', email: o.email ?? 'bola.receipt@example.com',
    plate: plate(), vehicleCategoryId, customerCategoryId: regularId, months: 1, amountKobo: 2_000_000,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const passId = res.body.id as string;
  const periodId = res.body.awaitingPayment.periodId as string;
  const sent = await admin('POST', `/admin/passes/${passId}/periods/${periodId}/link`);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const token = tokenIn(mail.sent[mail.sent.length - 1]);
  const c = await fetch(`${t.url}/pass-pay/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': someIp() }, body: JSON.stringify({ token }),
  });
  assert.equal(((await c.json()) as { state: string }).state, 'CHECKOUT');
  const payment = await t.prisma.payment.findFirstOrThrow({ where: { passPeriodId: periodId } });
  t.monnify.verifyAnswers.set(payment.reference, monnifyAnswer(payment.reference, 2_000_000, o.method ? { paymentMethod: o.method } : {}));
  await jobs.verifyOne(payment.reference);
  const receipt = await t.prisma.emailMessage.findFirst({ where: { paymentId: payment.id, kind: 'PASS_RECEIPT' }, orderBy: { createdAt: 'desc' } });
  return { passId, periodId, token, payment, receipt, plate: res.body.plate as string };
}

/** POST /sendgrid/events with exactly these bytes and headers. */
async function postEvents(body: string, headers: Record<string, string>, ip = someIp()) {
  const res = await fetch(`${t.url}/sendgrid/events`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers }, body,
  });
  return { status: res.status, body: await res.text() };
}
function signed(body: string, timestamp = String(Math.floor(Date.now() / 1000)), key: KeyObject = eventKey) {
  const signature = sign('sha256', Buffer.concat([Buffer.from(timestamp), Buffer.from(body)]), { key, dsaEncoding: 'der' }).toString('base64');
  return { 'X-Twilio-Email-Event-Webhook-Signature': signature, 'X-Twilio-Email-Event-Webhook-Timestamp': timestamp };
}
const eventsFor = (m: string, ...names: string[]) =>
  JSON.stringify(names.map((event, i) => ({ email: 'bola.receipt@example.com', event, m, sg_event_id: `e${i}`, timestamp: 1765450000 + i }))) + '\r\n';

// ------------------------------------------------------------- rule 7

test('M0 rule 7: no real key reached this test process, before or after the app booted; a test run reads no .env file', () => {
  assert.ok(isTestRun(process.env), "Node's test runner marks this process (NODE_TEST_CONTEXT)");
  assert.equal(envFileOptions(process.env).ignoreEnvFile, true);
  // Prisma Client loads the .env it was generated next to, every time a client is made, filling
  // every variable not already set. The harness generates it with no .env in sight.
  const generated = readFileSync(require.resolve('.prisma/client/index.js'), 'utf8');
  const envPaths = generated.match(/"relativeEnvPaths": (\{[^}]*\})/)?.[1] ?? '';
  assert.ok(!/"(rootEnvPath|schemaEnvPath)": "/.test(envPaths), `the Prisma client loads a .env file at run time (${envPaths.replace(/\s+/g, ' ')}): generate it with no .env in sight (the harness's gen.sh)`);
  for (const env of [handedIn, {
    sendgrid: process.env.SENDGRID_API_KEY, monnifyKey: process.env.MONNIFY_API_KEY, monnifySecret: process.env.MONNIFY_SECRET_KEY,
    monnifyContract: process.env.MONNIFY_CONTRACT_CODE, paystack: undefined,
  }]) {
    assert.ok(!/^SG\./.test(env.sendgrid ?? ''), 'a real-looking SENDGRID_API_KEY (SG.) is visible to the tests');
    // Monnify keys come only from a test's own fake values, set inside its own file; none may be handed in (MK_TEST_ included).
    assert.equal(env.monnifyKey ?? '', '', 'a MONNIFY_API_KEY is visible to the tests');
    assert.equal(env.monnifySecret ?? '', '', 'a MONNIFY_SECRET_KEY is visible to the tests');
    assert.equal(env.monnifyContract ?? '', '', 'a MONNIFY_CONTRACT_CODE is visible to the tests');
  }
  assert.ok(!/^sk_live_/.test(handedIn.paystack ?? ''), 'a live Paystack key is visible to the tests');
});

test('M0b rule 7: the app module, loaded in a folder holding a decoy .env, takes nothing from it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qrpark-decoy-'));
  try {
    // A decoy, not a key: it only has the shape of one.
    writeFileSync(join(dir, '.env'), 'SENDGRID_API_KEY=SG.decoy-not-a-key\nMONNIFY_API_KEY=MK_PROD_DECOY\nQRPARK_DECOY=1\n');
    const appModule = join(__dirname, '..', 'app.module.js');
    const out = execFileSync(process.execPath, ['-e', `require(${JSON.stringify(appModule)}); console.log(JSON.stringify({ d: process.env.QRPARK_DECOY ?? null, s: process.env.SENDGRID_API_KEY ?? null }))`], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', NODE_TEST_CONTEXT: 'child-v8' },
      encoding: 'utf8',
    });
    const seen = JSON.parse(out.trim().split('\n').pop()!);
    assert.deepEqual(seen, { d: null, s: null }, 'the decoy .env was read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- the transport

const sample: MailMessage = {
  ref: '00000000-0000-4000-8000-000000000001', to: 'holder@example.com', fromAddress: 'passes@gsds.com.ng', fromName: 'Garki Market Parking',
  subject: 'Your parking pass payment link — Garki Market Parking', text: 'Hello\nhttps://qrpark-api.test.invalid/pay#abc', html: '<p>Hello</p>',
};

test('M1 (P10) every message turns click and open tracking OFF, and names our message in custom_args; sandbox only in sendgrid-sandbox', async () => {
  for (const sandbox of [true, false]) {
    const body = sendGridBody(sample, sandbox);
    assert.equal(body.tracking_settings.click_tracking.enable, false);
    assert.equal(body.tracking_settings.click_tracking.enable_text, false);
    assert.equal(body.tracking_settings.open_tracking.enable, false);
    assert.equal(body.mail_settings.sandbox_mode.enable, sandbox);
    assert.deepEqual(body.personalizations[0].custom_args, { m: sample.ref });
    assert.deepEqual(body.from, { email: 'passes@gsds.com.ng', name: 'Garki Market Parking' });
  }
  // What actually goes on the wire, through the transport, for a link email and a receipt email made by the app.
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(null, { status: 202, headers: { 'x-message-id': 'sg-1' } });
  }) as unknown as typeof fetch;
  const transport = new SendGridTransport('SG.fake-test-key', true, process.env, fake);
  const p = await paidOnline();
  await receipts.process(p.payment.id, 0);
  const made = mail.sent.slice(-2);
  assert.deepEqual(made.map((m) => m.subject.split(' — ')[0]), ['Your parking pass payment link', 'Your parking pass receipt']);
  for (const message of made) assert.deepEqual(await transport.send(message), { ok: true, messageId: 'sg-1' });
  assert.equal(seen.length, 2);
  for (const { url, init } of seen) {
    assert.equal(url, SENDGRID_SEND_URL);
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body));
    assert.equal(body.tracking_settings.click_tracking.enable, false);
    assert.equal(body.tracking_settings.open_tracking.enable, false);
    assert.equal(body.mail_settings.sandbox_mode.enable, true);
  }
});

test('M2 rule 7: the transport REFUSES to call out in a test run with the real fetch, or to any host but api.sendgrid.com', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(null, { status: 202 });
  }) as typeof fetch;
  try {
    assert.deepEqual(await new SendGridTransport('SG.fake-test-key', true).send(sample), { ok: false, category: 'test-run' });
    assert.deepEqual(await new SendGridTransport('SG.fake-test-key', false, { NODE_ENV: 'test' }).send(sample), { ok: false, category: 'test-run' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0, 'no request was made');
  let injected = 0;
  const fake = (async () => {
    injected += 1;
    return new Response(null, { status: 202 });
  }) as unknown as typeof fetch;
  for (const url of ['https://api.sendgrid.com.evil.example/v3/mail/send', 'http://api.sendgrid.com/v3/mail/send', 'https://api.sendgrid.com:8443/v3/mail/send', 'https://127.0.0.1/v3/mail/send', 'not a url']) {
    assert.deepEqual(await new SendGridTransport('SG.fake-test-key', true, {}, fake, url).send(sample), { ok: false, category: 'not-sendgrid' }, url);
  }
  assert.equal(injected, 0);
  const answers: Array<[number, string]> = [[401, 'refused-key'], [403, 'refused-key'], [400, 'refused-request'], [429, 'rate-limited'], [500, 'sendgrid-error'], [200, 'refused']];
  for (const [status, category] of answers) {
    const f = (async () => new Response('{"errors":[{"message":"holder@example.com is bad"}]}', { status })) as unknown as typeof fetch;
    assert.deepEqual(await new SendGridTransport('SG.fake-test-key', true, {}, f).send(sample), { ok: false, category });
  }
  const thrower = (async () => { throw new Error('connect to holder@example.com failed'); }) as unknown as typeof fetch;
  assert.deepEqual(await new SendGridTransport('SG.fake-test-key', true, {}, thrower).send(sample), { ok: false, category: 'unreachable' });
});

test('M3 start-up: MAIL_DELIVERY off|sendgrid-sandbox|sendgrid; not off needs the key, the from-address and PASS_PAY_URL = https://<API_HOST>/pay; no value is echoed', () => {
  const good = {
    MAIL_DELIVERY: 'sendgrid-sandbox', SENDGRID_API_KEY: 'SG.secret-value-xyz', MAIL_FROM_ADDRESS: 'passes@gsds.com.ng',
    API_HOST: 'qrpark-api.gsds.com.ng', PASS_PAY_URL: 'https://qrpark-api.gsds.com.ng/pay',
  };
  assert.doesNotThrow(() => assertMailConfig(good));
  assert.doesNotThrow(() => assertMailConfig({ ...good, MAIL_DELIVERY: 'sendgrid' }));
  const refused: Array<[Record<string, string>, RegExp]> = [
    [{ ...good, SENDGRID_API_KEY: '' }, /needs SENDGRID_API_KEY/],
    [{ ...good, MAIL_FROM_ADDRESS: '' }, /needs MAIL_FROM_ADDRESS/],
    [{ ...good, MAIL_FROM_ADDRESS: 'not-an-address' }, /MAIL_FROM_ADDRESS is not an email address/],
    [{ ...good, PASS_PAY_URL: '' }, /needs PASS_PAY_URL/],
    [{ ...good, PASS_PAY_URL: 'https://evil.example/pay' }, /on our own API host/],
    [{ ...good, PASS_PAY_URL: 'http://qrpark-api.gsds.com.ng/pay' }, /https/],
    [{ ...good, PASS_PAY_URL: 'https://qrpark-api.gsds.com.ng:8443/pay' }, /https/],
    [{ ...good, API_HOST: '' }, /needs API_HOST/],
    [{ ...good, MAIL_DELIVERY: 'smtp' }, /MAIL_DELIVERY must be off, sendgrid-sandbox or sendgrid/],
    [{ ...good, SENDGRID_EVENT_PUBLIC_KEY: 'not-a-key' }, /SENDGRID_EVENT_PUBLIC_KEY/],
  ];
  for (const [env, message] of refused) {
    let error: Error | undefined;
    try {
      assertMailConfig(env);
    } catch (e) {
      error = e as Error;
    }
    assert.ok(error, JSON.stringify(Object.keys(env)));
    assert.match(error.message, message);
    assert.ok(!error.message.includes('SG.secret-value-xyz') && !error.message.includes('evil.example'), 'no value echoed');
  }
  // Off needs nothing.
  assert.doesNotThrow(() => assertMailConfig({ MAIL_DELIVERY: 'off' }));
});

// ------------------------------------------------------------- receipts

test('M4 (P16) the receipt: made in the paying transaction, the job holds only the paymentId, 5 attempts with backoff from 30 s; no token, no QR', async () => {
  const p = await paidOnline();
  assert.ok(p.receipt, 'a receipt row');
  assert.equal(p.receipt.status, 'SENDING');
  assert.equal(p.receipt.passId, p.passId);
  const options = new ReceiptMailService(t.prisma as never, null as never, null as never, null as never).jobOptions(p.receipt.id);
  assert.deepEqual(options, { jobId: `receipt-${p.receipt.id}`, attempts: RECEIPT_ATTEMPTS, backoff: { type: 'exponential', delay: RECEIPT_BACKOFF_MS }, removeOnComplete: true, removeOnFail: 50 });
  assert.equal(RECEIPT_ATTEMPTS, 5);
  assert.equal(RECEIPT_BACKOFF_MS, 30_000);
  assert.equal(await receipts.process(p.payment.id, 0), 'accepted');
  const message = mail.sent[mail.sent.length - 1];
  assert.equal(message.subject, 'Your parking pass receipt — Garki Market Parking');
  assert.equal(message.fromName, 'Garki Market Parking');
  assert.equal(message.to, 'bola.receipt@example.com');
  assert.match(message.text, /^Hello Bola,\n\nWe have received your payment\. Thank you\./);
  assert.match(message.text, new RegExp(`Vehicle: ${p.plate}\\nAmount paid: ₦20,000\\nPaid by: card, \\d{1,2} \\w{3} \\d{4}, \\d{2}:\\d{2}\\nReference: ${p.payment.reference}\\nPass valid: `));
  assert.ok(message.text.endsWith('Garki Market Parking\nOffice: Gate 2'));
  const qr = await t.prisma.passToken.findFirstOrThrow({ where: { passId: p.passId } });
  for (const part of [message.text, message.html, message.subject]) {
    assert.ok(!part.includes(p.token), 'no link token');
    assert.ok(!part.includes(qr.token), 'no QR token');
    assert.ok(!part.includes('/pay#'), 'no link');
    assert.ok(!/e-?parking/i.test(part), 'never E-Parking');
  }
  assert.ok(!message.subject.includes(p.plate) && !message.subject.includes('20,000'), 'the subject has no plate or amount');
  const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt.id } });
  assert.equal(row.status, 'ACCEPTED');
  assert.equal(row.attempts, 1);
  // A transfer says so.
  const tr = await paidOnline({ method: 'ACCOUNT_TRANSFER' });
  await receipts.process(tr.payment.id, 0);
  assert.match(mail.sent[mail.sent.length - 1].text, /Paid by: bank transfer, /);
});

test('M5 (P16) retried 4 times then delivered: four failures keep it SENDING, the fifth try is accepted, then SendGrid says delivered', async () => {
  const p = await paidOnline();
  let tries = 0;
  mail.answer = () => (++tries <= 4 ? { ok: false, category: 'sendgrid-error' } : { ok: true, messageId: 'sg-5' });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal(await receipts.process(p.payment.id, attempt), 'retry');
    const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
    assert.equal(row.status, 'SENDING');
    assert.equal(row.attempts, attempt + 1);
    assert.equal(row.errorCategory, 'sendgrid-error');
  }
  assert.equal(await receipts.process(p.payment.id, 4), 'accepted');
  let row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
  assert.equal(row.status, 'ACCEPTED');
  assert.equal(row.attempts, 5);
  const body = eventsFor(row.id, 'delivered');
  assert.equal((await postEvents(body, signed(body))).status, 200);
  row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
  assert.equal(row.status, 'DELIVERED');
  assert.ok(row.lastEventAt);
  const page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.emails.receipt.status, 'DELIVERED');
  assert.equal(page.emails.receipt.resendable, false);
});

test('M6 (P16) five failures -> FAILED, the pass page offers "Send receipt again", which is audited and sends it', async () => {
  const p = await paidOnline();
  mail.answer = () => ({ ok: false, category: 'unreachable' });
  for (let attempt = 0; attempt < 4; attempt += 1) assert.equal(await receipts.process(p.payment.id, attempt), 'retry');
  assert.equal(await receipts.process(p.payment.id, 4), 'failed');
  const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
  assert.equal(row.status, 'FAILED');
  assert.equal(row.attempts, 5);
  let page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.emails.receipt.status, 'FAILED');
  assert.equal(page.emails.receipt.resendable, true);
  assert.equal(page.emails.receipt.periodId, p.periodId);

  // Only an admin.
  assert.equal((await as(t, t.users.booth.id, 'POST', `/admin/passes/${p.passId}/periods/${p.periodId}/receipt-email`)).status, 403);
  mail.answer = () => ({ ok: true, messageId: 'sg-again' });
  const again = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/receipt-email`);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const rows = await t.prisma.emailMessage.findMany({ where: { paymentId: p.payment.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map((r) => r.status), ['FAILED', 'SENDING']);
  const [audit] = await t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: 'PASS_RECEIPT_EMAIL_RESENT', targetId: rows[1].id } });
  assert.deepEqual(audit.detail, { plate: p.plate, periodSeq: 1 });
  assert.equal(audit.actorId, t.users.admin.id);
  assert.equal(await receipts.process(p.payment.id, 0), 'accepted');
  page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.emails.receipt.status, 'ACCEPTED');
  // Not again while it is sent.
  const twice = await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/receipt-email`);
  assert.equal(twice.status, 409);
  assert.match(twice.body.message, /sent or still being sent/);
});

test('M7 (P16) the real "mail" queue: four failures, then delivered on the fifth attempt (backoff shortened for the test)', async () => {
  receipts.startQueue();
  // What goes into Redis: the job's data, as handed to BullMQ.
  const queue = (receipts as unknown as { queue: { add: (name: string, data: unknown, opts: unknown) => Promise<unknown> } }).queue;
  const queued: unknown[] = [];
  const add = queue.add.bind(queue);
  queue.add = (name, data, opts) => {
    queued.push(data);
    return add(name, data, opts);
  };
  try {
    let tries = 0;
    // Only the receipt fails; the link email goes through.
    mail.answer = (m) => (m.subject.startsWith('Your parking pass receipt') && ++tries <= 4 ? { ok: false, category: 'timeout' } : { ok: true, messageId: 'sg-q' });
    // The queue is up, so settling queues the receipt; the worker sends it from here on.
    const p = await paidOnline();
    const deadline = Date.now() + 20_000;
    let row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
    while (row.status === 'SENDING' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: p.receipt!.id } });
    }
    assert.equal(row.status, 'ACCEPTED');
    assert.equal(row.attempts, 5);
    assert.equal(tries, 5, 'four failures, then the fifth attempt');
    assert.deepEqual(queued, [{ paymentId: p.payment.id }], 'the job holds only the payment id: no address, text or token');
  } finally {
    await receipts.onModuleDestroy();
  }
});

test('M8 (P18) MAIL_DELIVERY off sends nothing: the receipt is recorded NOT_SENT, no try, no resend; the pass page says mail is off', async () => {
  const service = t.app.get(MailService);
  const transport = service.transport;
  try {
    // The link needs mail on; it is sent first, then mail goes off before the payment is confirmed.
    const sentBefore = mail.sent.length;
    service.transport = null;
    const p = await paidOnline().catch(() => null);
    assert.equal(p, null, 'no link can be sent with mail off (PASS-2a)');
    service.transport = transport;
    const q = await (async () => {
      const r = await admin('POST', '/admin/passes', {
        holderName: 'Chi Eze', phone: '+234 801 234 5678', email: 'chi@example.com', plate: plate(), vehicleCategoryId, customerCategoryId: regularId, months: 1, amountKobo: 2_000_000,
      });
      const passId = r.body.id as string;
      const periodId = r.body.awaitingPayment.periodId as string;
      await admin('POST', `/admin/passes/${passId}/periods/${periodId}/link`);
      const token = tokenIn(mail.sent[mail.sent.length - 1]);
      await fetch(`${t.url}/pass-pay/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': someIp() }, body: JSON.stringify({ token }) });
      const payment = await t.prisma.payment.findFirstOrThrow({ where: { passPeriodId: periodId } });
      return { passId, periodId, payment };
    })();
    const sentWithLink = mail.sent.length;
    assert.equal(sentWithLink, sentBefore + 1);
    service.transport = null;
    t.monnify.verifyAnswers.set(q.payment.reference, monnifyAnswer(q.payment.reference, 2_000_000));
    await jobs.verifyOne(q.payment.reference);
    const row = await t.prisma.emailMessage.findFirstOrThrow({ where: { paymentId: q.payment.id } });
    assert.equal(row.status, 'NOT_SENT');
    assert.equal(await receipts.process(q.payment.id, 0), 'nothing');
    assert.equal(mail.sent.length, sentWithLink, 'nothing was sent');
    const again = await admin('POST', `/admin/passes/${q.passId}/periods/${q.periodId}/receipt-email`);
    assert.equal(again.status, 409);
    assert.match(again.body.message, /Email is turned off/);
    const page = (await admin('GET', `/admin/passes/${q.passId}`)).body;
    assert.equal(page.emails.receipt.status, 'NOT_SENT');
    assert.equal(page.mailDelivery, 'off', 'this test server runs with MAIL_DELIVERY unset');
  } finally {
    service.transport = transport;
  }
});

test('M9 a receipt still SENDING after 15 minutes (its job was lost) shows "no answer" and may be sent again', async () => {
  const p = await paidOnline();
  await t.prisma.$executeRawUnsafe(`UPDATE email_message SET created_at = created_at - interval '16 minutes' WHERE id = $1::uuid`, p.receipt!.id);
  const page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.emails.receipt.status, 'NO_ANSWER');
  assert.equal(page.emails.receipt.resendable, true);
  assert.equal((await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/receipt-email`)).status, 201);
  const rows = await t.prisma.emailMessage.findMany({ where: { paymentId: p.payment.id }, orderBy: { createdAt: 'asc' } });
  assert.deepEqual(rows.map((r) => [r.status, r.errorCategory]), [['FAILED', 'replaced'], ['SENDING', null]], 'only the new row is sent');
});

// ------------------------------------------------------------- the signed event webhook

test('M10 (P17) SendGrid\'s own published test vector verifies with our check (P-256, SHA-256, timestamp + raw body)', () => {
  // From SendGrid's Node helper tests (sendgrid-nodejs packages/eventwebhook/src/eventwebhook.spec.js, MIT).
  const key = sendGridPublicKey('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE83T4O/n84iotIvIW4mdBgQ/7dAfSmpqIM8kF9mN1flpVKS3GRqe62gw+2fNNRaINXvVpiglSI8eNEc6wEA3F+g==');
  assert.ok(key);
  const payload = Buffer.from(JSON.stringify([{
    email: 'hello@world.com', event: 'dropped', reason: 'Bounced Address', sg_event_id: 'ZHJvcC0xMDk5NDkxOS1MUnpYbF9OSFN0T0doUTRrb2ZTbV9BLTA',
    sg_message_id: 'LRzXl_NHStOGhQ4kofSm_A.filterdrecv-p3mdw1-756b745b58-kmzbl-18-5F5FC76C-9.0', 'smtp-id': '<LRzXl_NHStOGhQ4kofSm_A@ismtpd0039p1iad1.sendgrid.net>', timestamp: 1600112492,
  }]) + '\r\n');
  const signature = 'MEUCIGHQVtGj+Y3LkG9fLcxf3qfI10QysgDWmMOVmxG0u6ZUAiEAyBiXDWzM+uOe5W0JuG+luQAbPIqHh89M15TluLtEZtM=';
  assert.equal(isValidSendGridSignature(key, payload, signature, '1600112502', 1600112502), true);
  assert.equal(isValidSendGridSignature(key, payload.subarray(0, payload.length - 2), signature, '1600112502', 1600112502), false, 'the raw bytes, trailing CRLF included');
  assert.equal(isValidSendGridSignature(key, payload, signature, '1600112503', 1600112503), false, 'the timestamp is signed');
  assert.equal(isValidSendGridSignature(key, payload, signature, '1600112502', 1600112502 + 3600), false, 'an old timestamp is refused');
  assert.equal(sendGridPublicKey(generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64')), null, 'only P-256');
});

test('M11 (P17) unsigned, wrong key, altered body or a replayed old timestamp -> 401 and nothing changes; valid -> applied', async () => {
  const p = await paidOnline();
  await receipts.process(p.payment.id, 0);
  const id = p.receipt!.id;
  const body = eventsFor(id, 'bounce');
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const refused: Array<[string, string, Record<string, string>]> = [
    ['unsigned', body, {}],
    ['timestamp only', body, { 'X-Twilio-Email-Event-Webhook-Timestamp': String(Math.floor(Date.now() / 1000)) }],
    ['wrong key', body, signed(body, undefined, other)],
    ['altered body', body.replace('bounce', 'delivered'), signed(body)],
    ['replayed old timestamp', body, signed(body, old)],
    ['far future timestamp', body, signed(body, String(Math.floor(Date.now() / 1000) + 3600))],
    ['garbage signature', body, { 'X-Twilio-Email-Event-Webhook-Signature': 'not base64!', 'X-Twilio-Email-Event-Webhook-Timestamp': String(Math.floor(Date.now() / 1000)) }],
  ];
  for (const [name, sent, headers] of refused) {
    const res = await postEvents(sent, headers);
    assert.equal(res.status, 401, name);
    const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id } });
    assert.equal(row.status, 'ACCEPTED', `${name}: nothing changed`);
    assert.equal(row.lastEventAt, null, `${name}: nothing changed`);
  }
  // No key configured: nothing can be verified.
  const saved = process.env.SENDGRID_EVENT_PUBLIC_KEY;
  delete process.env.SENDGRID_EVENT_PUBLIC_KEY;
  try {
    assert.equal((await postEvents(body, signed(body))).status, 401, 'no key configured');
  } finally {
    process.env.SENDGRID_EVENT_PUBLIC_KEY = saved;
  }
  const ok = await postEvents(body, signed(body));
  assert.equal(ok.status, 200);
  const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id } });
  assert.equal(row.status, 'BOUNCED');
  assert.ok(row.lastEventAt);
  const page = (await admin('GET', `/admin/passes/${p.passId}`)).body;
  assert.equal(page.emails.receipt.status, 'BOUNCED');
  assert.equal(page.emails.receipt.resendable, true);
});

test('M12 events in any order: a status only moves up (DEFERRED never hides DELIVERED; BOUNCED/DROPPED are final); spam report counts as delivered; unknown ids and events are ignored', async () => {
  const p = await paidOnline();
  await receipts.process(p.payment.id, 0);
  const id = p.receipt!.id;
  const status = async () => (await t.prisma.emailMessage.findUniqueOrThrow({ where: { id } })).status;
  const send = async (...names: string[]) => {
    const body = eventsFor(id, ...names);
    assert.equal((await postEvents(body, signed(body))).status, 200);
  };
  await send('deferred');
  assert.equal(await status(), 'DEFERRED');
  await send('delivered', 'deferred');
  assert.equal(await status(), 'DELIVERED');
  await send('spamreport');
  assert.equal(await status(), 'DELIVERED');
  await send('dropped');
  assert.equal(await status(), 'DROPPED');
  await send('delivered', 'deferred', 'processed', 'open');
  assert.equal(await status(), 'DROPPED');
  const unknown = JSON.stringify([{ event: 'delivered', m: '00000000-0000-4000-8000-0000000000ff' }, { event: 'delivered' }, { event: 'delivered', m: "x'; DROP TABLE email_message;--" }, 'junk', null]);
  const res = await postEvents(unknown, signed(unknown));
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).applied, 0);
  // Not JSON at all: the body parser refuses it (400) before the handler; nothing changes.
  const notJson = 'not json';
  assert.equal((await postEvents(notJson, signed(notJson))).status, 400);
  assert.equal(await status(), 'DROPPED');
});

test('M13 the event webhook is limited per address like the Monnify webhook (120 a minute)', async () => {
  const ip = someIp();
  let last = 0;
  for (let i = 0; i < 121; i += 1) last = (await postEvents('[]', {}, ip)).status;
  assert.equal(last, 429);
});

// ------------------------------------------------------------- the database and the logs

test('M14 the database: a receipt names a SUCCESS payment of its own pass; a row keeps its kind, pass, link and payment; attempts never go down', async () => {
  const p = await paidOnline();
  const q = await paidOnline();
  const insert = (passId: string, paymentId: string | null, kind = 'PASS_RECEIPT') =>
    t.prisma.$executeRawUnsafe(`INSERT INTO email_message (id, site_id, pass_id, payment_id, kind, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::email_kind, 'SENDING', now())`, t.siteId, passId, paymentId, kind);
  await assert.rejects(insert(p.passId, q.payment.id), /SUCCESS payment of its own pass/);
  await assert.rejects(insert(p.passId, null), /email_message_receipt_kind_check/);
  await assert.rejects(t.prisma.$executeRawUnsafe(`UPDATE email_message SET payment_id = $1::uuid WHERE id = $2::uuid`, q.payment.id, p.receipt!.id), /keeps its site, pass, kind, link, payment and period/);
  await t.prisma.emailMessage.update({ where: { id: p.receipt!.id }, data: { attempts: 3 } });
  await assert.rejects(t.prisma.$executeRawUnsafe(`UPDATE email_message SET attempts = 1 WHERE id = $1::uuid`, p.receipt!.id), /attempts never go down/);
  await assert.doesNotReject(insert(p.passId, p.payment.id));
});

test('M15 the logs of the send, worker and webhook paths hold no address, subject, body, token or key', async () => {
  const from = t.logs.length;
  const p = await paidOnline({ email: 'only.in.the.mail@example.com' });
  mail.answer = () => ({ ok: false, category: 'sendgrid-error' });
  await receipts.process(p.payment.id, 0);
  mail.answer = () => ({ ok: true, messageId: 'sg-log' });
  await receipts.process(p.payment.id, 1);
  const body = eventsFor(p.receipt!.id, 'delivered', 'spamreport');
  await postEvents(body, signed(body));
  await postEvents(body, {});
  await admin('POST', `/admin/passes/${p.passId}/periods/${p.periodId}/receipt-email`);
  const lines = t.logs.slice(from).join('\n');
  assert.ok(lines.includes(`Mail PASS_RECEIPT ${p.receipt!.id}`), 'the paths did log (by id)');
  assert.ok(lines.includes('SendGrid events:'), 'the webhook logged');
  const sent = mail.sent.filter((m) => m.to === 'only.in.the.mail@example.com');
  assert.equal(sent.length, 3, 'the link, the receipt refused once, the receipt accepted');
  for (const secret of [
    'only.in.the.mail@example.com', 'bola.receipt@example.com', p.token, process.env.SENDGRID_EVENT_PUBLIC_KEY!,
    ...sent.map((m) => m.subject), 'We have received your payment', 'Your parking pass is ready to pay', 'Bearer', 'SG.',
  ]) {
    assert.ok(!lines.includes(secret), `a log line holds: ${secret.slice(0, 12)}`);
  }
  assert.equal(await t.prisma.emailMessage.count({ where: { errorCategory: { contains: '@' } } }), 0, 'no address in error_category');
});
