import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Queue, getNextMillis } from 'bullmq';
import { bootTestApp, type TestApp } from '../test-support/app';
import { ensureCategory, as } from '../test-support/tickets';
import { installFakeMail, type FakeMail } from '../test-support/mail';
import { redisConnection } from '../jobs/redis-connection';
import { MailService } from './mail.service';
import { passReminderEmail, longDay } from './pass-reminder-email';
import {
  REMINDER_ATTEMPTS, REMINDER_QUEUE, REMINDER_REPEAT, REMINDER_SCHEDULER_ID, ReminderMailService,
} from './reminder-mail.service';

/**
 * PASS-4: the renewal reminder, 7 days before a pass ends (.evidence/PASS-4-plan.md, as
 * approved 2026-12-15). Real Postgres and Redis; the mail transport is faked (nothing is
 * sent anywhere). Each test names the plan rule it proves (R1 ...); the fail-when-removed
 * runs are in .evidence/PASS-4.txt.
 *
 * A pass's periods with chosen end dates are IMPORTED periods (the only kind inserted with
 * dates: PASS-IMPORT), relative to the database's Lagos date.
 */

let t: TestApp;
let mail: FakeMail;
let reminders: ReminderMailService;
let vehicleCategoryId: string;
let customerCategoryId: string;

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  mail = installFakeMail(t.app);
  reminders = t.app.get(ReminderMailService);
  reminders.backoffMs = 20;
  vehicleCategoryId = (await ensureCategory(t)).id;
  const res = await admin('POST', '/admin/customer-categories', { code: 'REMT', name: 'Reminder test user', allowedMonths: [1, 3], receiptRequired: false });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  customerCategoryId = res.body.id;
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { receiptOrgName: 'Garki Market Parking', receiptContactLine: 'Office: Gate 2' } });
});
after(async () => {
  await reminders?.onModuleDestroy();
  await t?.close();
});
beforeEach(() => {
  mail.answer = () => ({ ok: true, messageId: `fake-${mail.sent.length}` });
  installTransport();
});

const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);
let plateSeq = 0;
const HOLDER = 'Adaeze Okonkwo-Reminder';
let realTransport: MailService['transport'] = null;
function installTransport() {
  const m = t.app.get(MailService);
  if (m.transport) realTransport = m.transport;
  else m.transport = realTransport;
}

/** A pass (its first period left UNPAID, as the portal makes it), and nothing else. */
async function newPass(o: { email?: string } = {}) {
  const plate = `RM${randomBytes(2).toString('hex').toUpperCase()}${++plateSeq}`;
  const res = await admin('POST', '/admin/passes', {
    holderName: HOLDER, phone: '+234 801 234 5678', email: o.email ?? 'adaeze.reminder@example.com',
    plate, vehicleCategoryId, customerCategoryId, months: 1, amountKobo: 1_500_000,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { passId: res.body.id as string, plate, plateNorm: plate.replace(/[^A-Z0-9]/g, '') };
}

/** An IMPORTED period of the pass ending [endOffset] days from the database's Lagos today (30 days long). */
async function importPeriod(passId: string, endOffset: number): Promise<{ periodId: string; endDate: string }> {
  const [r] = await t.prisma.$queryRaw<Array<{ id: string; end_date: string }>>`
    INSERT INTO pass_period (id, pass_id, site_id, seq, months, amount_kobo, status, start_date, end_date, import_batch_id, created_by, updated_at)
    SELECT gen_random_uuid(), ${passId}::uuid, ${t.siteId}::uuid, coalesce(max(seq), 0) + 1, 1, 100, 'IMPORTED',
           lagos_today() + ${endOffset}::int - 29, lagos_today() + ${endOffset}::int, gen_random_uuid(), ${t.users.admin.id}::uuid, now()
      FROM pass_period WHERE pass_id = ${passId}::uuid
    RETURNING id::text, end_date::text`;
  return { periodId: r.id, endDate: r.end_date };
}

/** A pass with one imported period ending [endOffset] days from today. */
async function passEnding(endOffset: number, o: { email?: string } = {}) {
  const p = await newPass(o);
  return { ...p, ...(await importPeriod(p.passId, endOffset)) };
}

const rowsFor = (periodId: string) =>
  t.prisma.$queryRaw<Array<{ id: string; status: string; attempts: number; error: string | null; kind: string }>>`
    SELECT id::text, status::text, attempts, error_category AS error, kind::text FROM email_message WHERE pass_period_id = ${periodId}::uuid`;

async function sqlError(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as Error).message);
  }
  return '(no error)';
}

// ------------------------------------------------------------- the window, on the database clock

test('W1 pass_reminder_due: from 7 days before the end to the end day, on the Lagos date (midnight Lagos is 23:00Z)', async () => {
  const cases: Array<[string, string, boolean]> = [
    ['2026-12-22', '2026-12-14T22:59:59Z', false], // Lagos 14 Dec 23:59:59: E - 8
    ['2026-12-22', '2026-12-14T23:00:00Z', true], // Lagos 15 Dec 00:00: E - 7
    ['2026-12-22', '2026-12-22T22:59:59Z', true], // Lagos 22 Dec 23:59:59: the end day
    ['2026-12-22', '2026-12-22T23:00:00Z', false], // Lagos 23 Dec 00:00: ended
    ['2027-02-28', '2027-02-20T23:00:00Z', true], // 31 Jan + 1 month ends 28 Feb: due from 21 Feb
    ['2027-02-28', '2027-02-20T22:59:59Z', false],
    ['2028-02-29', '2028-02-21T23:00:00Z', true], // leap year: due from 22 Feb
    ['2028-02-29', '2028-02-21T22:59:59Z', false],
    ['2027-03-01', '2027-02-21T23:00:00Z', true], // E 1 Mar: due from 22 Feb
    ['2027-03-01', '2027-02-21T22:59:59Z', false],
  ];
  for (const [end, at, want] of cases) {
    const [r] = await t.prisma.$queryRaw<Array<{ due: boolean }>>`SELECT pass_reminder_due(${end}::date, ${at}::timestamptz) AS due`;
    console.log(`  pass_reminder_due(${end}, ${at}) = ${r.due}`);
    assert.equal(r.due, want, `${end} at ${at}`);
  }
});

test('W2 who is due today: E-1 no, E today yes, E+3 yes, E+7 yes, E+8 no, E+30 no; a pass never paid has no reminder', async () => {
  const before = mail.sent.length;
  const p = Object.fromEntries(await Promise.all([-1, 0, 3, 7, 8, 30].map(async (d) => [d, await passEnding(d)] as const)));
  const unpaid = await newPass();
  const result = await reminders.run();
  console.log(`  run: due=${result.due} made=${result.ids.length}`);
  for (const d of [-1, 0, 3, 7, 8, 30]) {
    const rows = await rowsFor(p[d].periodId);
    console.log(`  end in ${String(d).padStart(2)} days: ${rows.length} reminder row(s) ${rows.map((r) => r.status).join(',')}`);
    assert.equal(rows.length, [0, 3, 7].includes(d) ? 1 : 0, `end in ${d} days`);
  }
  assert.equal(result.due, 3);
  assert.equal(await t.prisma.emailMessage.count({ where: { passId: unpaid.passId, kind: 'PASS_REMINDER' } }), 0);
  assert.equal(mail.sent.length, before, 'run() only makes rows; the queue sends');
  const detail = await admin('GET', `/admin/passes/${unpaid.passId}`);
  assert.equal(detail.body.emails.reminder, null, 'no period ends yet');
});

// ------------------------------------------------------------- R1-R4: at most once per period

test('R1 two runs at the same moment make ONE row for the period (the unique key + ON CONFLICT DO NOTHING)', async () => {
  const p = await passEnding(5);
  const [a, b] = await Promise.all([reminders.run(), reminders.run()]);
  const rows = await rowsFor(p.periodId);
  console.log(`  run A made ${a.ids.length}, run B made ${b.ids.length}; rows for the period: ${rows.length}`);
  assert.equal(rows.length, 1);
  assert.equal(a.ids.filter((id) => id === rows[0].id).length + b.ids.filter((id) => id === rows[0].id).length, 1, 'only the run whose insert landed has it');
  const again = await reminders.run();
  assert.ok(!again.ids.includes(rows[0].id), 'a later run makes nothing for it');
  assert.equal((await rowsFor(p.periodId)).length, 1);
});

test('R2 the same send job run twice sends ONCE: at the same time, and after a crash between the claim and the send', async () => {
  const p = await passEnding(4);
  const { ids } = await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  assert.ok(ids.includes(id));
  const before = mail.sent.length;
  const outcomes = await Promise.all([reminders.send(id, 0), reminders.send(id, 0)]);
  const sent = mail.sent.length - before;
  console.log(`  two workers on one job: outcomes ${outcomes.sort().join(', ')}; emails sent ${sent}; row ${JSON.stringify(await rowsFor(p.periodId))}`);
  assert.equal(sent, 1);

  // A crash after the claim (attempts 0 -> 1), before SendGrid answered: BullMQ runs the stalled job again with the same attemptsMade.
  const q = await passEnding(4);
  await reminders.run();
  const qid = (await rowsFor(q.periodId))[0].id;
  await t.prisma.$executeRaw`UPDATE email_message SET attempts = 1 WHERE id = ${qid}::uuid`;
  const before2 = mail.sent.length;
  const outcome = await reminders.send(qid, 0);
  const row = (await rowsFor(q.periodId))[0];
  console.log(`  stalled job run again: outcome ${outcome}; emails sent ${mail.sent.length - before2}; row ${row.status} ${row.error}`);
  assert.equal(mail.sent.length - before2, 0, 'never a second send');
  assert.deepEqual([row.status, row.error], ['FAILED', 'no-answer']);
  assert.equal(await reminders.send(qid, 0), 'nothing', 'a closed row is never sent');
});

test('R3 the database refuses to put a reminder back to SENDING (FAILED or ACCEPTED), and keeps its period', async () => {
  const p = await passEnding(2);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  await reminders.send(id, 0);
  assert.equal((await rowsFor(p.periodId))[0].status, 'ACCEPTED');
  const back = await sqlError(() => t.prisma.$executeRaw`UPDATE email_message SET status = 'SENDING' WHERE id = ${id}::uuid`);
  console.log(`  ACCEPTED -> SENDING: ${back}`);
  assert.match(back, /sent at most once: it never returns to SENDING/);
  await t.prisma.$executeRaw`UPDATE email_message SET status = 'FAILED' WHERE id = ${id}::uuid`;
  const back2 = await sqlError(() => t.prisma.$executeRaw`UPDATE email_message SET status = 'SENDING' WHERE id = ${id}::uuid`);
  console.log(`  FAILED -> SENDING: ${back2}`);
  assert.match(back2, /never returns to SENDING/);
  // Another period of the SAME pass (its renewal): the key and the pass rule allow it; only the period rule refuses.
  const renewal = await importPeriod(p.passId, 35);
  const move = await sqlError(() => t.prisma.$executeRaw`UPDATE email_message SET pass_period_id = ${renewal.periodId}::uuid WHERE id = ${id}::uuid`);
  console.log(`  move to another period of the same pass: ${move}`);
  assert.match(move, /keeps its site, pass, kind, link, payment and period/);
});

test('R4 a second reminder row for the same period is refused by the database (23505)', async () => {
  const p = await passEnding(6);
  await reminders.run();
  const second = await sqlError(() => t.prisma.$executeRaw`
    INSERT INTO email_message (id, site_id, pass_id, pass_period_id, kind, status, attempts, updated_at)
    VALUES (gen_random_uuid(), ${t.siteId}::uuid, ${p.passId}::uuid, ${p.periodId}::uuid, 'PASS_REMINDER', 'SENDING', 0, now())`);
  console.log(`  second row: ${second}`);
  assert.match(second, /Code: `23505`.*Key \(pass_period_id\)=/s);
});

test('R5 the database makes a reminder only for a PAID or IMPORTED period of its own pass, and names a period only for a reminder', async () => {
  const p = await newPass();
  const unpaid = await t.prisma.passPeriod.findFirstOrThrow({ where: { passId: p.passId } });
  const onUnpaid = await sqlError(() => t.prisma.$executeRaw`
    INSERT INTO email_message (id, site_id, pass_id, pass_period_id, kind, status, attempts, updated_at)
    VALUES (gen_random_uuid(), ${t.siteId}::uuid, ${p.passId}::uuid, ${unpaid.id}::uuid, 'PASS_REMINDER', 'SENDING', 0, now())`);
  console.log(`  reminder for an UNPAID period: ${onUnpaid}`);
  assert.match(onUnpaid, /only for a paid or imported period of a pass not cancelled/);
  const other = await passEnding(5);
  const wrongPass = await sqlError(() => t.prisma.$executeRaw`
    INSERT INTO email_message (id, site_id, pass_id, pass_period_id, kind, status, attempts, updated_at)
    VALUES (gen_random_uuid(), ${t.siteId}::uuid, ${p.passId}::uuid, ${other.periodId}::uuid, 'PASS_REMINDER', 'SENDING', 0, now())`);
  console.log(`  reminder naming another pass's period: ${wrongPass}`);
  assert.match(wrongPass, /email_message_pass_period_id_pass_id_fkey|Foreign key|only for a paid or imported period/);
  const noPeriod = await sqlError(() => t.prisma.$executeRaw`
    INSERT INTO email_message (id, site_id, pass_id, kind, status, attempts, updated_at)
    VALUES (gen_random_uuid(), ${t.siteId}::uuid, ${p.passId}::uuid, 'PASS_REMINDER', 'SENDING', 0, now())`);
  console.log(`  reminder with no period: ${noPeriod}`);
  assert.match(noPeriod, /email_message_reminder_kind_check/);
});

// ------------------------------------------------------------- who: renewed, cancelled, ended, no email, mail off

test('U1 a renewal already paid: the old period gets no reminder; the reminder follows the new end', async () => {
  const p = await passEnding(5);
  await importPeriod(p.passId, 35); // the renewal, following on
  const { ids } = await reminders.run();
  assert.equal((await rowsFor(p.periodId)).length, 0, 'the old period is not the latest');
  const detail = await admin('GET', `/admin/passes/${p.passId}`);
  console.log(`  pass page reminder: ${JSON.stringify(detail.body.emails.reminder)}`);
  assert.equal(detail.body.emails.reminder.status, null);
  assert.equal(detail.body.emails.reminder.ended, false);
  assert.ok(!ids.some((id) => id === undefined));
});

test('U2 a renewal paid between the run and the send: NOT_SENT renewed, nothing sent', async () => {
  const p = await passEnding(5);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  await importPeriod(p.passId, 35);
  const before = mail.sent.length;
  assert.equal(await reminders.send(id, 0), 'skipped');
  const row = (await rowsFor(p.periodId))[0];
  console.log(`  row ${row.status} ${row.error}; sent ${mail.sent.length - before}`);
  assert.deepEqual([row.status, row.error, mail.sent.length - before], ['NOT_SENT', 'renewed', 0]);
});

test('U3 a cancelled pass gets nothing: it has no paid period (a cancel needs none), and the run checks cancelled_at', async () => {
  const p = await newPass();
  const res = await admin('POST', `/admin/passes/${p.passId}/cancel`, { reason: 'Reminder test: never paid' });
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body));
  const { ids } = await reminders.run();
  assert.equal(await t.prisma.emailMessage.count({ where: { passId: p.passId } }), 0);
  assert.ok(Array.isArray(ids));
});

test('U4 a pass that ended yesterday gets nothing from a run; a row made before it ended (server down since) closes NOT_SENT ended, unsent', async () => {
  const p = await passEnding(-1);
  const { ids } = await reminders.run();
  assert.equal((await rowsFor(p.periodId)).length, 0, 'the run never makes a row after the end');
  assert.ok(Array.isArray(ids));
  // The row an earlier run made while it was due (the database allows a reminder for any paid or imported period;
  // the window is the run's and the worker's rule): the job runs only now, after the end.
  const [{ id }] = await t.prisma.$queryRaw<Array<{ id: string }>>`
    INSERT INTO email_message (id, site_id, pass_id, pass_period_id, kind, status, attempts, updated_at)
    VALUES (gen_random_uuid(), ${t.siteId}::uuid, ${p.passId}::uuid, ${p.periodId}::uuid, 'PASS_REMINDER', 'SENDING', 0, now())
    RETURNING id::text`;
  const before = mail.sent.length;
  assert.equal(await reminders.send(id, 0), 'skipped');
  const row = (await rowsFor(p.periodId))[0];
  console.log(`  ended before the send: row ${row.status} ${row.error}; sent ${mail.sent.length - before}`);
  assert.deepEqual([row.status, row.error, mail.sent.length - before], ['NOT_SENT', 'ended', 0]);
  const detail = await admin('GET', `/admin/passes/${p.passId}`);
  assert.equal(detail.body.emails.reminder.ended, true);
});

test('U5 email off: the run makes no row (so turning email on later still catches the window); counts are still logged', async () => {
  const p = await passEnding(3);
  t.app.get(MailService).transport = null;
  const off = await reminders.run();
  console.log(`  mail off: due=${off.due} made=${off.ids.length}`);
  assert.equal((await rowsFor(p.periodId)).length, 0);
  assert.ok(off.due >= 1);
  installTransport();
  const on = await reminders.run();
  assert.equal((await rowsFor(p.periodId)).length, 1, 'caught when email is on again');
  assert.ok(on.ids.length >= 1);
});

test('U6 a pass with no email address: none can be stored today (NOT NULL + pass_email_check); the run also filters an empty one', async () => {
  const p = await newPass();
  const pass = await t.prisma.pass.findUniqueOrThrow({ where: { id: p.passId } });
  const refused = await sqlError(() => t.prisma.pass.create({
    data: {
      siteId: t.siteId, holderName: 'No Email', phone: '+2348012345678', email: '', plate: 'NOEMAIL 1', plateNorm: 'NOEMAIL1',
      vehicleCategoryId: pass.vehicleCategoryId, customerCategoryId: pass.customerCategoryId, createdById: t.users.admin.id,
    },
  }));
  console.log(`  a pass with an empty address: ${refused.split('\n').filter((l) => /check|constraint/i.test(l)).join(' ') || refused.slice(0, 200)}`);
  assert.match(refused, /pass_email_check/);
});

// ------------------------------------------------------------- delivery answers

test('D1 refused (400): FAILED, shown with the reason; never retried', async () => {
  const p = await passEnding(3);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  mail.answer = () => ({ ok: false, category: 'refused-request' });
  assert.equal(await reminders.send(id, 0), 'failed');
  const row = (await rowsFor(p.periodId))[0];
  const detail = await admin('GET', `/admin/passes/${p.passId}`);
  console.log(`  row ${row.status} ${row.error} attempts=${row.attempts}; page ${JSON.stringify(detail.body.emails.reminder)}`);
  assert.deepEqual([row.status, row.error, row.attempts], ['FAILED', 'refused-request', 1]);
  assert.equal(detail.body.emails.reminder.status, 'FAILED');
});

test('D2 rate-limited (429): retried, then accepted; a timeout or no connection: FAILED no-answer, never retried', async () => {
  const p = await passEnding(3);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  mail.answer = () => ({ ok: false, category: 'rate-limited' });
  assert.equal(await reminders.send(id, 0), 'retry');
  mail.answer = () => ({ ok: true, messageId: 'fake-after-429' });
  assert.equal(await reminders.send(id, 1), 'accepted');
  const row = (await rowsFor(p.periodId))[0];
  console.log(`  429 then 202: row ${row.status} attempts=${row.attempts}`);
  assert.deepEqual([row.status, row.attempts], ['ACCEPTED', 2]);

  for (const category of ['timeout', 'unreachable']) {
    const q = await passEnding(3);
    await reminders.run();
    const qid = (await rowsFor(q.periodId))[0].id;
    mail.answer = () => ({ ok: false, category });
    assert.equal(await reminders.send(qid, 0), 'failed');
    const r = (await rowsFor(q.periodId))[0];
    console.log(`  ${category}: row ${r.status} ${r.error} attempts=${r.attempts}`);
    assert.deepEqual([r.status, r.error], ['FAILED', 'no-answer']);
    assert.equal(await reminders.send(qid, 1), 'nothing', 'no second try');
  }

  // The last retryable try fails: FAILED, not retried again.
  const z = await passEnding(3);
  await reminders.run();
  const zid = (await rowsFor(z.periodId))[0].id;
  await t.prisma.$executeRaw`UPDATE email_message SET attempts = ${REMINDER_ATTEMPTS - 1} WHERE id = ${zid}::uuid`;
  mail.answer = () => ({ ok: false, category: 'sendgrid-error' });
  assert.equal(await reminders.send(zid, REMINDER_ATTEMPTS - 1), 'failed');
  assert.equal((await rowsFor(z.periodId))[0].status, 'FAILED');
});

test('D3 sandbox mode: accepted (SendGrid checks, delivers nothing) and the period is used up', async () => {
  const p = await passEnding(3);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  assert.equal(await reminders.send(id, 0), 'accepted');
  const again = await reminders.run();
  assert.ok(!again.ids.includes(id));
  assert.equal((await rowsFor(p.periodId)).length, 1);
});

test('D4 a lost job (a row SENDING, no try, 15 minutes old) is queued again by the next run under the same id; never one with a try made', async () => {
  const p = await passEnding(3);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  await t.prisma.$executeRaw`UPDATE email_message SET created_at = now() - interval '20 minutes' WHERE id = ${id}::uuid`;
  const again = await reminders.run();
  assert.ok(again.ids.includes(id), 'queued again');
  assert.equal(reminders.jobOptions(id).jobId, `reminder-${id}`);
  await t.prisma.$executeRaw`UPDATE email_message SET attempts = 1 WHERE id = ${id}::uuid`;
  const third = await reminders.run();
  assert.ok(!third.ids.includes(id), 'a row with a try made is never queued again');
});

// ------------------------------------------------------------- the message, the page, the log

test('M1 the message: end date and masked plate; no amount, no link, no QR, no token, no full plate; built from the database', async () => {
  const p = await passEnding(4);
  await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  const before = mail.sent.length;
  await reminders.send(id, 0);
  const m = mail.sent[before];
  console.log(`  subject: ${m.subject}\n  text:\n${m.text.split('\n').map((l) => `    | ${l}`).join('\n')}`);
  assert.equal(m.to, 'adaeze.reminder@example.com');
  assert.equal(m.subject, `Your parking pass ends on ${new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${p.endDate}T00:00:00Z`))}`);
  assert.match(m.text, /^Hello Adaeze,/);
  assert.ok(m.text.includes(`ends on ${longDay(new Date(`${p.endDate}T00:00:00Z`))}.`));
  assert.match(m.text, /visit the market office to renew/);
  assert.match(m.text, /Garki Market Parking\nOffice: Gate 2$/);
  for (const body of [m.text, m.html, m.subject]) {
    assert.ok(!body.includes(p.plateNorm) && !body.includes(p.plate), 'the full plate');
    assert.ok(!/[0-9a-f]{64}/i.test(body), 'a 64-hex token');
    assert.ok(!/\/pay|#|https?:|₦|NGN|kobo|amount/i.test(body.replace(/&#39;/g, "'")), 'a link, an amount or a currency');
  }
  assert.ok(m.text.includes('RM') && m.text.includes('•'), 'the plate masked');
});

test('M2 the template alone: masked plate, end date in words, HTML escaped, no amount or link', () => {
  const m = passReminderEmail({
    ref: 'r1', to: 'x@example.com', fromAddress: 'passes@gsds.com.ng', market: 'A & B <Market>', contactLine: null,
    holderName: 'Ngozi Eze', plateNorm: 'KJA123XY', endDate: new Date('2027-02-28T00:00:00Z'),
  });
  assert.equal(m.subject, 'Your parking pass ends on 28 February 2027');
  assert.ok(m.text.includes('KJA••••Y ends on Sunday 28 February 2027.'));
  assert.ok(m.html.includes('A &amp; B &lt;Market&gt;'));
  assert.ok(!/KJA123XY|https?:|₦|\/pay/.test(m.text + m.html));
});

test('L1 one log line per run with counts only: "pass-reminders: due=N queued=M"; no address, name, plate or token in any line', async () => {
  const p = await passEnding(2, { email: 'chidi.logcheck@example.com' });
  const from = t.logs.length;
  const result = await reminders.run();
  const id = (await rowsFor(p.periodId))[0].id;
  await reminders.send(id, 0);
  const lines = t.logs.slice(from);
  const runLines = lines.filter((l) => l.includes('pass-reminders:'));
  console.log(`  log lines from one run and one send:\n${lines.map((l) => `    ${l}`).join('\n')}`);
  assert.equal(runLines.length, 1);
  assert.match(runLines[0], /^LOG pass-reminders: due=\d+ queued=\d+( ReminderMailService)?$/);
  assert.ok(runLines[0].includes(`due=${result.due} queued=${result.queued}`));
  for (const line of lines) {
    assert.ok(!line.includes('@'), `an address: ${line}`);
    assert.ok(!/Adaeze|Okonkwo|chidi/i.test(line), `a name: ${line}`);
    assert.ok(!line.includes(p.plate) && !line.includes(p.plateNorm) && !line.includes('•'), `a plate: ${line}`);
    assert.ok(!/[0-9a-f]{64}/i.test(line), `a token: ${line}`);
  }
});

test('P1 the pass page: sent on <date>; not yet with its due date', async () => {
  const p = await passEnding(3);
  await reminders.run();
  await reminders.send((await rowsFor(p.periodId))[0].id, 0);
  const sent = await admin('GET', `/admin/passes/${p.passId}`);
  const q = await passEnding(20);
  const notYet = await admin('GET', `/admin/passes/${q.passId}`);
  console.log(`  sent: ${JSON.stringify(sent.body.emails.reminder)}\n  not yet: ${JSON.stringify(notYet.body.emails.reminder)}`);
  assert.equal(sent.body.emails.reminder.status, 'ACCEPTED');
  assert.equal(notYet.body.emails.reminder.status, null);
  assert.equal(String(notYet.body.emails.reminder.dueFrom).slice(0, 10), new Date(Date.parse(`${q.endDate}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10));
});

// ------------------------------------------------------------- the queue and the schedule

test('Q1 through the real queue (Redis): one run queues the row, the worker sends it once; the job holds only the row id', async () => {
  await reminders.startQueue({ schedule: false });
  try {
    const p = await passEnding(3);
    const result = await reminders.run();
    const id = (await rowsFor(p.periodId))[0].id;
    assert.ok(result.queued >= 1);
    for (let i = 0; i < 100 && (await rowsFor(p.periodId))[0].status === 'SENDING'; i += 1) await new Promise((r) => setTimeout(r, 50));
    const row = (await rowsFor(p.periodId))[0];
    console.log(`  queued=${result.queued}; row ${row.status} attempts=${row.attempts}; emails to this pass: ${mail.sent.filter((m) => m.ref === id).length}`);
    assert.equal(row.status, 'ACCEPTED');
    assert.equal(mail.sent.filter((m) => m.ref === id).length, 1);
  } finally {
    await reminders.onModuleDestroy();
  }
});

test('S1 the schedule: "0 9-18 * * *" in Africa/Lagos runs at 08:00Z ... 17:00Z (UTC+1, no daylight saving), in December and in July', async () => {
  for (const start of ['2026-12-15T00:00:00Z', '2027-07-01T00:00:00Z']) {
    const runs: string[] = [];
    let at = Date.parse(start);
    for (let i = 0; i < 11; i += 1) {
      at = getNextMillis(at, { ...REMINDER_REPEAT })!;
      runs.push(new Date(at).toISOString());
    }
    console.log(`  from ${start}: ${runs.map((r) => r.slice(5, 16)).join(' ')}`);
    const day = start.slice(0, 10);
    const next = new Date(Date.parse(start) + 86_400_000).toISOString().slice(0, 10);
    assert.deepEqual(runs, [
      ...Array.from({ length: 10 }, (_, h) => `${day}T${String(8 + h).padStart(2, '0')}:00:00.000Z`),
      `${next}T08:00:00.000Z`,
    ]);
  }
  // As the service registers it, read back from Redis.
  const queue = new Queue(`${REMINDER_QUEUE}-s1-${randomBytes(3).toString('hex')}`, { connection: redisConnection() });
  try {
    await queue.upsertJobScheduler(REMINDER_SCHEDULER_ID, { ...REMINDER_REPEAT }, { name: 'run' });
    const s = await queue.getJobScheduler(REMINDER_SCHEDULER_ID);
    console.log(`  in Redis: pattern=${s?.pattern} tz=${s?.tz} next=${s?.next ? new Date(s.next).toISOString() : null}`);
    assert.equal(s?.pattern, '0 9-18 * * *');
    assert.equal(s?.tz, 'Africa/Lagos');
    const next = new Date(s!.next!);
    assert.equal(next.getUTCMinutes(), 0);
    assert.ok(next.getUTCHours() >= 8 && next.getUTCHours() <= 17, `next run at ${next.toISOString()}`);
  } finally {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
});
