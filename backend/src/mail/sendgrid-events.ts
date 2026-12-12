import { createPublicKey, verify, type KeyObject } from 'node:crypto';

/**
 * PASS-2b: SendGrid's Signed Event Webhook. Written new, from SendGrid's own
 * documentation and helpers (quoted in .evidence/PASS-2b.txt):
 *   - headers X-Twilio-Email-Event-Webhook-Signature and
 *     X-Twilio-Email-Event-Webhook-Timestamp;
 *   - ECDSA over SHA-256 of the timestamp followed by the RAW body bytes, no
 *     separator; the signature is base64 of DER;
 *   - the verification key is shown as base64 of a DER SubjectPublicKeyInfo
 *     (SendGrid's Java helper: X509EncodedKeySpec of the base64-decoded key;
 *     Python: the same text between PEM lines). It is a P-256 key.
 * Checked with node:crypto (no new dependency) against SendGrid's own
 * published test vector (pass-mail.lifecycle.test.ts).
 *
 * SendGrid's pages give no freshness rule; ours: a timestamp more than
 * SENDGRID_MAX_AGE_S old, or SENDGRID_MAX_AHEAD_S ahead, is refused.
 */
export const SENDGRID_SIGNATURE_HEADER = 'x-twilio-email-event-webhook-signature';
export const SENDGRID_TIMESTAMP_HEADER = 'x-twilio-email-event-webhook-timestamp';
export const SENDGRID_MAX_AGE_S = 10 * 60;
export const SENDGRID_MAX_AHEAD_S = 60;

/** The configured key as a P-256 public key, or null when it is not one. */
export function sendGridPublicKey(base64: string | undefined): KeyObject | null {
  const text = base64?.trim();
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length > 400) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch {
    return null;
  }
}

/**
 * True only for a signature by [key] over timestamp + raw body, with a fresh
 * timestamp. Anything missing or malformed is false; nothing throws.
 */
export function isValidSendGridSignature(
  key: KeyObject | null,
  rawBody: Buffer | undefined,
  signature: string | undefined,
  timestamp: string | undefined,
  nowSeconds: number,
): boolean {
  if (!key || !rawBody || typeof signature !== 'string' || typeof timestamp !== 'string') return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const age = nowSeconds - Number(timestamp);
  if (age > SENDGRID_MAX_AGE_S || age < -SENDGRID_MAX_AHEAD_S) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature) || signature.length > 200) return false;
  try {
    return verify('sha256', Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]), { key, dsaEncoding: 'der' }, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/** SendGrid's event names -> our email status. A spam report means it was delivered. */
export const SENDGRID_EVENT_STATUS: Record<string, 'DELIVERED' | 'BOUNCED' | 'DROPPED' | 'DEFERRED'> = {
  delivered: 'DELIVERED',
  bounce: 'BOUNCED',
  dropped: 'DROPPED',
  deferred: 'DEFERRED',
  spamreport: 'DELIVERED',
  'spam report': 'DELIVERED',
};

/**
 * An event may arrive late or out of order: a status only moves to one of
 * equal or higher rank. DEFERRED never hides DELIVERED; a later BOUNCED or
 * DROPPED is the final word.
 */
export const EMAIL_STATUS_RANK: Record<string, number> = {
  SENDING: 0, ACCEPTED: 0, FAILED: 0, NOT_SENT: 0,
  DEFERRED: 1,
  DELIVERED: 2,
  BOUNCED: 3, DROPPED: 3,
};
