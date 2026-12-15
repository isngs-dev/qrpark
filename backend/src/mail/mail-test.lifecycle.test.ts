import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp } from '../test-support/app';
import { installFakeMail, type FakeMail } from '../test-support/mail';
import { as, ensureCategory } from '../test-support/tickets';
import { MailService } from './mail.service';
import { SendGridTransport } from './sendgrid';
import { RedisService } from '../redis.service';
import { TEST_PER_ADMIN_PER_HOUR, TEST_PER_SITE_PER_DAY, TEST_REFUSED_TEXT } from './mail-test.service';

/**
 * PASS-2c: the admin's "Send test email" (Settings), through the real app
 * over HTTP, with the fake mail transport (nothing leaves the machine). T1..T7;
 * the fail-when-removed runs are in .evidence/PASS-2c.txt.
 */

let t: TestApp;
let mail: FakeMail;
let service: MailService;
const savedAllow = process.env.MAIL_TEST_ALLOW;

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  mail = installFakeMail(t.app);
  service = t.app.get(MailService);
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { receiptOrgName: 'Garki Market Parking' } });
});
after(async () => {
  await t?.close();
  if (savedAllow === undefined) delete process.env.MAIL_TEST_ALLOW;
  else process.env.MAIL_TEST_ALLOW = savedAllow;
});
beforeEach(async () => {
  mail.answer = () => ({ ok: true, messageId: `fake-${mail.sent.length}` });
  delete process.env.MAIL_TEST_ALLOW;
  // Every test starts under the limits.
  const redis = t.app.get(RedisService).connection();
  const keys = await redis.keys('mail-test:*');
  if (keys.length) await redis.del(...keys);
});

const sendTest = (to: unknown, userId = t.users.admin.id) => as(t, userId, 'POST', '/admin/mail/test', { to });
const audits = () => t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: 'MAIL_TEST_SENT' }, orderBy: { occurredAt: 'asc' } });

test('T1 a test email goes to an address on our own sending domain: ONE fixed message, no pass, no link, no token; recorded MAIL_TEST with no pass; audited with the address and "sent"', async () => {
  const before = mail.sent.length;
  const res = await sendTest('Office@GSDS.com.ng');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result, 'sent');
  assert.equal(mail.sent.length, before + 1);
  const m = mail.sent[mail.sent.length - 1];
  assert.equal(m.to, 'office@gsds.com.ng');
  assert.equal(m.fromName, 'Garki Market Parking');
  assert.equal(m.subject, 'Test email from Garki Market Parking');
  assert.ok(!/\/pay|#|token|plate|₦|E-Parking/i.test(m.text + m.html), 'no link, token, plate, amount or E-Parking');
  const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: res.body.emailId } });
  assert.equal(row.kind, 'MAIL_TEST');
  assert.equal(row.passId, null);
  assert.equal(row.status, 'ACCEPTED');
  assert.equal(m.ref, row.id, 'SendGrid events map back to this row');
  const last = (await audits()).at(-1)!;
  assert.equal(last.actorId, t.users.admin.id);
  assert.deepEqual(last.detail, { to: 'office@gsds.com.ng', result: 'sent', device: 'test-device-1' });
  const status = await as(t, t.users.admin.id, 'GET', '/admin/mail/test');
  assert.equal(status.body.last.status, 'ACCEPTED');
  assert.equal(status.body.domain, 'gsds.com.ng');
});

test('T2 a stranger\'s address is refused (400) and never echoed or kept; an address the server administrator allowed (MAIL_TEST_ALLOW) is accepted', async () => {
  const before = mail.sent.length;
  const res = await sendTest('someone.else@example.com');
  assert.equal(res.status, 400);
  assert.equal(res.body.message, TEST_REFUSED_TEXT);
  assert.ok(!JSON.stringify(res.body).includes('example.com'));
  assert.equal(mail.sent.length, before);
  const last = (await audits()).at(-1)!;
  assert.deepEqual(last.detail, { result: 'refused-recipient', device: 'test-device-1' });
  assert.ok(!JSON.stringify(await t.prisma.auditLog.findMany({ where: { siteId: t.siteId } })).includes('someone.else@example.com'));
  // A look-alike domain is not ours.
  assert.equal((await sendTest('x@gsds.com.ng.example.com')).status, 400);
  assert.equal((await sendTest('x@evilgsds.com.ng')).status, 400);
  process.env.MAIL_TEST_ALLOW = 'Owner.Test@gmail.com, other@yahoo.com';
  const ok = await sendTest('owner.test@gmail.com');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(mail.sent.at(-1)!.to, 'owner.test@gmail.com');
  assert.equal((await sendTest('not-an-address')).status, 400);
});

test(`T3 limits: ${TEST_PER_ADMIN_PER_HOUR} an hour per admin, ${TEST_PER_SITE_PER_DAY} a day per site (429); Redis down -> 503 and nothing sent`, async () => {
  for (let i = 0; i < TEST_PER_ADMIN_PER_HOUR; i += 1) assert.equal((await sendTest('a@gsds.com.ng')).status, 200);
  const over = await sendTest('a@gsds.com.ng');
  assert.equal(over.status, 429);
  assert.match(over.body.message, /at most 3 an hour/);
  // Another admin may still send, until the site's day is used up.
  const redis = t.app.get(RedisService).connection();
  const siteKey = (await redis.keys('mail-test:site:*'))[0];
  await redis.set(siteKey, String(TEST_PER_SITE_PER_DAY), 'PX', 60_000);
  const other = await t.prisma.appUser.findFirst({ where: { siteId: t.siteId, role: 'ADMIN', id: { not: t.users.admin.id }, isActive: true } });
  if (other) {
    const day = await sendTest('a@gsds.com.ng', other.id);
    assert.equal(day.status, 429);
    assert.match(day.body.message, /at most 10 a day/);
  }
  // Redis down: fail closed.
  await redis.del(...(await redis.keys('mail-test:*')));
  const before = mail.sent.length;
  const real = redis.eval.bind(redis);
  (redis as unknown as { eval: unknown }).eval = async () => {
    throw new Error('down');
  };
  try {
    const down = await sendTest('a@gsds.com.ng');
    assert.equal(down.status, 503);
    assert.equal(mail.sent.length, before);
  } finally {
    (redis as unknown as { eval: unknown }).eval = real;
  }
});

test('T4 honest results: mail off -> "off", nothing sent, audited without an address; SendGrid refuses -> "refused" in plain words, the row FAILED', async () => {
  const transport = service.transport;
  service.transport = null;
  try {
    const before = mail.sent.length;
    const off = await sendTest('a@gsds.com.ng');
    assert.equal(off.status, 200);
    assert.equal(off.body.result, 'off');
    assert.match(off.body.message, /Email is off on this server/);
    assert.equal(mail.sent.length, before);
    assert.deepEqual((await audits()).at(-1)!.detail, { result: 'off', device: 'test-device-1' });
  } finally {
    service.transport = transport;
  }
  mail.answer = () => ({ ok: false, category: 'refused-key' });
  const refused = await sendTest('a@gsds.com.ng');
  assert.equal(refused.body.result, 'refused');
  assert.match(refused.body.message, /SendGrid refused our key/);
  assert.equal((await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: refused.body.emailId } })).status, 'FAILED');
});

test('T5 the message SendGrid would get turns click and open tracking OFF and names our row in custom_args (the real transport, a fake fetch)', async () => {
  let body: Record<string, any> | null = null;
  const transport = new SendGridTransport('test-not-a-key', false, process.env, async (_url, init) => {
    body = JSON.parse(String((init as RequestInit).body));
    return new Response(null, { status: 202, headers: { 'x-message-id': 'm1' } });
  });
  const saved = service.transport;
  service.transport = transport;
  try {
    const res = await sendTest('a@gsds.com.ng');
    assert.equal(res.body.result, 'sent', JSON.stringify(res.body));
  } finally {
    service.transport = saved;
  }
  assert.ok(body, 'the transport built a request');
  const b = body as Record<string, any>;
  assert.equal(b.tracking_settings.click_tracking.enable, false);
  assert.equal(b.tracking_settings.open_tracking.enable, false);
  assert.equal(typeof b.personalizations[0].custom_args.m, 'string');
});

test('T6 no address, subject or body in any log line of the test email', async () => {
  const before = t.logs.length;
  await sendTest('logcheck@gsds.com.ng');
  mail.answer = () => ({ ok: false, category: 'refused-request' });
  await sendTest('logcheck@gsds.com.ng');
  await sendTest('stranger@example.com');
  const lines = t.logs.slice(before).join('\n');
  for (const secret of ['logcheck@gsds.com.ng', 'stranger@example.com', 'Test email from', 'No action is needed']) {
    assert.ok(!lines.includes(secret), secret);
  }
});

test('T7 the database: a MAIL_TEST row has no pass; every other kind needs its pass (each insert is refused by that check alone)', async () => {
  // A real pass and a real link, so nothing else refuses the rows.
  const vehicleCategoryId = (await ensureCategory(t)).id;
  const cat = await as(t, t.users.admin.id, 'POST', '/admin/customer-categories', { code: 'MTEST', name: 'Mail test T7', allowedMonths: [1], receiptRequired: false });
  assert.equal(cat.status, 201, JSON.stringify(cat.body));
  const pass = await as(t, t.users.admin.id, 'POST', '/admin/passes', {
    holderName: 'Test Holder', phone: '+234 801 000 0007', email: 'holder@example.com', plate: `MT7 ${Date.now() % 100000}`,
    vehicleCategoryId, customerCategoryId: cat.body.id, months: 1, amountKobo: 1_000_000,
  });
  assert.equal(pass.status, 201, JSON.stringify(pass.body));
  const passId: string = pass.body.id;
  const periodId: string = pass.body.awaitingPayment.periodId;
  const [link] = await t.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO pass_pay_link (id, site_id, pass_period_id, token_hash, created_by) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, md5(random()::text) || md5(random()::text), $3::uuid) RETURNING id::text AS id`,
    t.siteId, periodId, t.users.admin.id,
  );
  // A test email WITH a pass.
  await assert.rejects(
    t.prisma.$executeRawUnsafe(`INSERT INTO email_message (id, site_id, pass_id, kind, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'MAIL_TEST', 'SENDING', now())`, t.siteId, passId),
    /email_message_test_kind_check/,
  );
  // A link email WITHOUT its pass.
  await assert.rejects(
    t.prisma.$executeRawUnsafe(
      `INSERT INTO email_message (id, site_id, pass_id, pass_pay_link_id, kind, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, NULL, $2::uuid, 'PASS_LINK', 'SENDING', now())`,
      t.siteId, link.id,
    ),
    /email_message_test_kind_check/,
  );
  // The same link email WITH its pass is accepted (the check is what refused it).
  assert.equal(
    await t.prisma.$executeRawUnsafe(
      `INSERT INTO email_message (id, site_id, pass_id, pass_pay_link_id, kind, status, updated_at) VALUES (gen_random_uuid(), $1::uuid, $3::uuid, $2::uuid, 'PASS_LINK', 'SENDING', now())`,
      t.siteId, link.id, passId,
    ),
    1,
  );
});

// ------------------------------------------------------------- PASS-4: "Reminder (sample)"

const sendSample = (to: unknown, sample: unknown = 'REMINDER') => as(t, t.users.admin.id, 'POST', '/admin/mail/test', { to, sample });

test('T8 PASS-4 "Reminder (sample)": the real reminder text with sample data (sample name, plate masked, end date 5 days ahead, database clock); kind MAIL_TEST, no pass touched, no PASS_REMINDER row; audited with sample REMINDER', async () => {
  const reminders = () => t.prisma.emailMessage.count({ where: { kind: 'PASS_REMINDER' } });
  const passes = () => t.prisma.pass.count({ where: { siteId: t.siteId } });
  const [remindersBefore, passesBefore, sentBefore] = [await reminders(), await passes(), mail.sent.length];
  const res = await sendSample('office@gsds.com.ng');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result, 'sent');
  const m = mail.sent[sentBefore];
  const [{ d }] = await t.prisma.$queryRaw<Array<{ d: Date }>>`SELECT (lagos_today() + 5) AS d`;
  const long = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d).replace(',', '');
  console.log(`  subject: ${m.subject}\n  text:\n${m.text.split('\n').map((l) => `    | ${l}`).join('\n')}`);
  assert.equal(m.subject, `Your parking pass ends on ${new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(d)}`);
  assert.match(m.text, /^Hello Sample,\n\nYour parking pass for ABC••••Y ends on /);
  assert.ok(m.text.includes(`ends on ${long}.`));
  assert.match(m.text, /visit the market office to renew/);
  assert.ok(!/ABC123XY|\/pay|#|https?:|₦|amount/i.test(m.text + m.html), 'no full plate, link or amount');
  const row = await t.prisma.emailMessage.findUniqueOrThrow({ where: { id: res.body.emailId } });
  assert.deepEqual([row.kind, row.passId, row.passPeriodId, row.status], ['MAIL_TEST', null, null, 'ACCEPTED']);
  assert.equal(await reminders(), remindersBefore, 'no PASS_REMINDER row');
  assert.equal(await passes(), passesBefore, 'no pass made or touched');
  const last = (await audits()).at(-1)!;
  assert.deepEqual({ ...(last.detail as object), device: undefined }, { to: 'office@gsds.com.ng', result: 'sent', device: undefined, sample: 'REMINDER' });
});

test('T9 PASS-4 the sample goes through the same allow-list and limits: a stranger refused (never echoed), the hourly limit counts it; an unknown sample is a 400', async () => {
  const sentBefore = mail.sent.length;
  const refused = await sendSample('someone@example.com');
  assert.equal(refused.status, 400);
  assert.equal(refused.body.message, TEST_REFUSED_TEXT);
  assert.ok(!JSON.stringify(refused.body).includes('example.com'));
  for (let i = 0; i < TEST_PER_ADMIN_PER_HOUR; i += 1) assert.equal((await sendSample('office@gsds.com.ng')).status, 200);
  const over = await sendSample('office@gsds.com.ng');
  assert.equal(over.status, 429);
  const plain = await sendTest('office@gsds.com.ng');
  assert.equal(plain.status, 429, 'the plain test shares the limit');
  assert.equal(mail.sent.length, sentBefore + TEST_PER_ADMIN_PER_HOUR);
  const bad = await sendSample('office@gsds.com.ng', 'RECEIPT');
  assert.equal(bad.status, 400);
  console.log(`  stranger ${refused.status}; ${TEST_PER_ADMIN_PER_HOUR} samples 200; next ${over.status}; plain test ${plain.status}; sample "RECEIPT" ${bad.status}`);
});
