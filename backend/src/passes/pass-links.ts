import { createHash, randomBytes } from 'node:crypto';

/**
 * PASS-2: the pass payment link's pure rules. Written new.
 *
 * The token is 32 random bytes (256 bits), base64url: 43 characters. It is
 * never derived from an id, a reference, the amount or the plate. Only its
 * SHA-256 is stored (pass_pay_link.token_hash). It travels in the link's "#"
 * fragment, which browsers never send, so no server, proxy or access log
 * receives it; the pay page sends it in a POST body, never logged.
 */

/** A link lives this long from its creation (database clock; pass_pay_link_expiry_check). */
export const LINK_HOURS = 24;
/** An email with no answer from the mail service after this long is shown "not sent". */
export const EMAIL_ANSWER_MINUTES = 2;
/** A Monnify checkout lasts 40 minutes: until then a second open of the link gets the SAME checkout. */
export const CHECKOUT_REUSE_MINUTES = 40;

export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function newLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

/** SHA-256 (hex) of the token as text. Computed for ANY input, so a malformed token costs the same lookup as a real one. */
export function linkTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** "Ada Obi" -> "Ada"; the pay page and the email greet by first name only. */
export function firstNameOf(holderName: string): string {
  return holderName.trim().split(/\s+/)[0] ?? '';
}

/** "Ada Obi" -> "O"; "" for a single name. */
export function surnameInitialOf(holderName: string): string {
  const parts = holderName.trim().split(/\s+/);
  return parts.length > 1 ? (parts[parts.length - 1][0] ?? '').toUpperCase() : '';
}

/** The plate on the public pay page: first 3 and last character kept, the rest masked ("ABC123XY" -> "ABC••••Y"). */
export function maskPlate(plateNorm: string): string {
  if (plateNorm.length <= 2) return '•'.repeat(plateNorm.length);
  if (plateNorm.length <= 4) return `${plateNorm[0]}${'•'.repeat(plateNorm.length - 2)}${plateNorm[plateNorm.length - 1]}`;
  return `${plateNorm.slice(0, 3)}${'•'.repeat(plateNorm.length - 4)}${plateNorm[plateNorm.length - 1]}`;
}

/** Whole kobo as naira text, without floating point: 1500000 -> "₦15,000", 150050 -> "₦1,500.50". */
export function nairaText(kobo: number): string {
  if (!Number.isSafeInteger(kobo) || kobo < 0) throw new Error('kobo must be a whole number');
  const naira = String(Math.floor(kobo / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rest = kobo % 100;
  return rest === 0 ? `₦${naira}` : `₦${naira}.${String(rest).padStart(2, '0')}`;
}
