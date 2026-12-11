import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMAIL_STATUS_LABELS, LINK_REVOKE_LABELS, LINK_STATE_LABELS, PASS_FILTERS, passFilter } from '../lib/passes-types.ts';
import { AUDIT_ACTION_LABELS } from '../lib/reports-types.ts';

/** PASS-2: the portal's payment link words. Every state the backend can send has plain words; nothing shows a raw code. */

test('every link state, revoke reason and email status the backend sends has a label', () => {
  assert.deepEqual(Object.keys(LINK_STATE_LABELS).sort(), ['EXPIRED', 'LIVE', 'REVOKED', 'USED']);
  assert.deepEqual(Object.keys(LINK_REVOKE_LABELS).sort(), ['ADMIN', 'CANCELLED', 'EMAIL_FAILED', 'REPLACED']);
  assert.deepEqual(Object.keys(EMAIL_STATUS_LABELS).sort(), ['ACCEPTED', 'FAILED', 'NOT_SENT', 'SENDING']);
  assert.match(EMAIL_STATUS_LABELS.NOT_SENT, /not sent/);
});

test('the list has "Link sent, unpaid"', () => {
  assert.equal(passFilter('link'), 'link');
  assert.equal(PASS_FILTERS.find((f) => f.value === 'link')?.label, 'Link sent, unpaid');
});

test('the audit log names the new actions, and the sticker row says what the server knows (Q7)', () => {
  assert.equal(AUDIT_ACTION_LABELS.PASS_LINK_SENT, 'Pass payment link sent');
  assert.equal(AUDIT_ACTION_LABELS.PASS_LINK_REVOKED, 'Pass payment link revoked');
  assert.equal(AUDIT_ACTION_LABELS.PASS_ONLINE_PAID, 'Pass paid online (confirmed by Monnify)');
  assert.equal(AUDIT_ACTION_LABELS.PASS_STICKER_PRINTED, 'Pass sticker QR issued for printing');
});
