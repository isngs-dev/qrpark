import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * PAY-2: verify a Monnify webhook signature. Pattern from
 * paystack/paystack.signature.ts (copied from eparking).
 *
 * Monnify sends `monnify-signature`: the HMAC-SHA512 of the raw request body,
 * keyed with the client secret key, as lowercase hex (developers.monnify.com,
 * "Webhooks"; the header is sent in production only, never in sandbox). An
 * unsigned or wrongly signed request is refused before anything in it is read.
 */
export function isValidMonnifySignature(
  rawBody: Buffer | undefined,
  signature: string | undefined,
  secretKey: string | undefined,
): boolean {
  if (!rawBody || !signature || !secretKey) return false;
  const given = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(given)) return false;
  const expected = createHmac('sha512', secretKey).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
