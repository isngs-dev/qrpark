import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REMINDER_REASONS, calendarDate, reminderLine, type ReminderInfo } from '../lib/passes-types.ts';

/** PASS-4: the pass page's "Reminder:" line (plan section 6) and the test email's "Reminder (sample)". */

const base: ReminderInfo = { status: null, at: null, error: null, dueFrom: '2026-12-15T00:00:00.000Z', endDate: '2026-12-22T00:00:00.000Z', ended: false };
const day = (iso: string) => iso.slice(0, 10);

test('R1 the reminder line: not yet with its due date; none after the end; sent on <date>; not sent with the reason; no period yet', () => {
  const lines = [
    reminderLine(null, day),
    reminderLine(base, day),
    reminderLine({ ...base, ended: true }, day),
    reminderLine({ ...base, status: 'SENDING', at: '2026-12-15T08:00:05.000Z' }, day),
    reminderLine({ ...base, status: 'ACCEPTED', at: '2026-12-15T08:00:05.000Z' }, day),
    reminderLine({ ...base, status: 'DELIVERED', at: '2026-12-15T08:01:00.000Z' }, day),
    reminderLine({ ...base, status: 'BOUNCED', at: '2026-12-15T08:01:00.000Z' }, day),
    reminderLine({ ...base, status: 'FAILED', at: '2026-12-15T08:00:05.000Z', error: 'refused-request' }, day),
    reminderLine({ ...base, status: 'FAILED', at: '2026-12-15T08:00:05.000Z', error: 'no-answer' }, day),
    reminderLine({ ...base, status: 'NO_ANSWER', at: '2026-12-15T08:00:05.000Z' }, day),
    reminderLine({ ...base, status: 'NOT_SENT', at: '2026-12-15T08:00:05.000Z', error: 'renewed' }, day),
    reminderLine({ ...base, status: 'NOT_SENT', at: '2026-12-15T08:00:05.000Z', error: 'something-new' }, day),
  ];
  for (const l of lines) console.log(`  ${l.bad ? 'RED ' : '    '}${l.text}`);
  assert.deepEqual(lines.map((l) => [l.text, l.bad]), [
    ['no period ends yet (the pass is not paid)', false],
    ['not yet: due from 15 Dec 2026 (the pass ends on 22 Dec 2026)', false],
    ['none: the pass ended on 22 Dec 2026', false],
    ['sending…', false],
    ['sent on 2026-12-15 · sent, waiting for delivery', false],
    ['sent on 2026-12-15 · delivered', false],
    ['sent on 2026-12-15 · bounced: the address was refused. Check the email address and phone the holder', true],
    ["not sent: SendGrid refused the message (check the holder's email address)", true],
    ['not sent: SendGrid did not answer; to avoid a double email it was not tried again', true],
    ['not sent: SendGrid did not answer; to avoid a double email it was not tried again', true],
    ['not sent: the pass was renewed before it went out', false],
    ['not sent: the mail service refused it', true],
  ]);
});

test('R4 no reminder words offer to send again (there is no send-again for reminders); DROPPED keeps the shared words, which offer nothing', () => {
  const statuses = ['ACCEPTED', 'DELIVERED', 'BOUNCED', 'DROPPED', 'DEFERRED'] as const;
  for (const status of statuses) {
    const { text } = reminderLine({ ...base, status, at: '2026-12-15T08:00:05.000Z' }, day);
    console.log(`  ${status.padEnd(9)} ${text}`);
    assert.ok(!/send (it )?again|resend/i.test(text), `${status}: ${text}`);
  }
  const dropped = reminderLine({ ...base, status: 'DROPPED', at: '2026-12-15T08:00:05.000Z' }, day).text;
  assert.equal(dropped, 'sent on 2026-12-15 · not delivered (SendGrid dropped it)');
});

test('R2 every reason the backend writes has plain words; a DATE column shows its own calendar day', () => {
  for (const reason of ['no-answer', 'renewed', 'ended', 'cancelled', 'no-address', 'mail-off', 'refused-key', 'refused-request', 'too-large', 'rate-limited', 'sendgrid-error']) {
    assert.ok(REMINDER_REASONS[reason], reason);
  }
  assert.equal(calendarDate('2027-02-28T00:00:00.000Z'), '28 Feb 2027');
});

test('R3 Settings: the test email offers "Reminder (sample)" and the action sends only TEST or REMINDER', () => {
  const form = readFileSync(new URL('../app/(portal)/settings/email/test-email-form.tsx', import.meta.url), 'utf8');
  assert.match(form, /<option value="TEST">Test message<\/option>/);
  assert.match(form, /<option value="REMINDER">Reminder \(sample\)<\/option>/);
  const actions = readFileSync(new URL('../lib/passes-actions.ts', import.meta.url), 'utf8');
  assert.match(actions, /const sample = text\(form, 'sample'\) === 'REMINDER' \? 'REMINDER' : 'TEST';/);
  assert.match(actions, /body: \{ to, sample \}/);
  const page = readFileSync(new URL('../app/(portal)/passes/[id]/page.tsx', import.meta.url), 'utf8');
  assert.match(page, /data-testid="reminder"/);
});
