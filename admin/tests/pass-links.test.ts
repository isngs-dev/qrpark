import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMAIL_STATUS_BAD, EMAIL_STATUS_LABELS, LINK_REVOKE_LABELS, LINK_STATE_LABELS, MAIL_DELIVERY_TEXT, PASS_FILTERS, passFilter } from '../lib/passes-types.ts';
import { AUDIT_ACTION_LABELS } from '../lib/reports-types.ts';

/** PASS-2: the portal's payment link words. Every state the backend can send has plain words; nothing shows a raw code. */

test('every link state, revoke reason and email status the backend sends has a label', () => {
  assert.deepEqual(Object.keys(LINK_STATE_LABELS).sort(), ['EXPIRED', 'LIVE', 'REVOKED', 'USED']);
  assert.deepEqual(Object.keys(LINK_REVOKE_LABELS).sort(), ['ADMIN', 'CANCELLED', 'CHECKOUT_STOPPED', 'EMAIL_FAILED', 'REPLACED']);
  // PASS-2b: SendGrid's events, mail off, and the derived NO_ANSWER (was NOT_SENT in PASS-2a).
  assert.deepEqual(Object.keys(EMAIL_STATUS_LABELS).sort(), ['ACCEPTED', 'BOUNCED', 'DEFERRED', 'DELIVERED', 'DROPPED', 'FAILED', 'NOT_SENT', 'NO_ANSWER', 'SENDING']);
  assert.match(EMAIL_STATUS_LABELS.NO_ANSWER, /not sent/);
});

test('PASS-2b: the email words of plan section 7.5; bounced and dropped are obvious; mail off is said', () => {
  assert.equal(EMAIL_STATUS_LABELS.ACCEPTED, 'sent, waiting for delivery');
  assert.equal(EMAIL_STATUS_LABELS.DELIVERED, 'delivered');
  assert.equal(EMAIL_STATUS_LABELS.BOUNCED, 'bounced: the address was refused. Check the email address, then send again');
  assert.equal(EMAIL_STATUS_LABELS.DROPPED, 'not delivered (SendGrid dropped it)');
  assert.equal(EMAIL_STATUS_LABELS.DEFERRED, 'delayed by the receiving server');
  assert.equal(EMAIL_STATUS_LABELS.FAILED, 'not sent');
  assert.equal(EMAIL_STATUS_LABELS.NOT_SENT, 'email is off on this server');
  assert.deepEqual([...EMAIL_STATUS_BAD].sort(), ['BOUNCED', 'DROPPED', 'FAILED', 'NO_ANSWER']);
  assert.match(MAIL_DELIVERY_TEXT.off!, /^Email is off on this server/);
  assert.match(MAIL_DELIVERY_TEXT['sendgrid-sandbox']!, /not delivered/);
  assert.equal(MAIL_DELIVERY_TEXT.sendgrid, null);
});

test('the list has "Link sent, unpaid"', () => {
  assert.equal(passFilter('link'), 'link');
  assert.equal(PASS_FILTERS.find((f) => f.value === 'link')?.label, 'Link sent, unpaid');
});

test('the audit log names the new actions, and the sticker row says what the server knows (Q7)', () => {
  assert.equal(AUDIT_ACTION_LABELS.PASS_LINK_SENT, 'Pass payment link sent');
  assert.equal(AUDIT_ACTION_LABELS.PASS_LINK_REVOKED, 'Pass payment link revoked');
  assert.equal(AUDIT_ACTION_LABELS.PASS_ONLINE_PAID, 'Pass paid online (confirmed by the gateway)');
  assert.equal(AUDIT_ACTION_LABELS.PASS_STICKER_PRINTED, 'Pass sticker QR issued for printing');
  assert.equal(AUDIT_ACTION_LABELS.PASS_RECEIPT_EMAIL_RESENT, 'Pass receipt email sent again');
});
