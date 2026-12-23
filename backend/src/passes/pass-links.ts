import { createHash, randomBytes } from 'node:crypto';
import type { PaymentProvider } from '@prisma/client';
import { MONNIFY_MIN_KOBO } from '../monnify/verdicts';
import { PAYSTACK_MIN_KOBO } from '../paystack/pass-verdicts';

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

/**
 * PASS-2c: the smallest amount the gateway takes: Monnify ₦20 (its own
 * refusal, monnify.gateway.ts), Paystack ₦50 (its API reference, "Supported
 * currency": NGN transaction minimum ₦ 50.00).
 */
export function gatewayMinKobo(provider: PaymentProvider): number {
  return provider === 'MONNIFY' ? MONNIFY_MIN_KOBO : PAYSTACK_MIN_KOBO;
}

export const gatewayLabel = (provider: PaymentProvider | null) => (provider === 'MONNIFY' ? 'Monnify' : 'Paystack');

/**
 * PASS-2c: whether "Pay by card or bank transfer now" can be offered for an
 * amount, and in plain words why not. Pure: the gateway and the pay page
 * address are passed in.
 */
export function deskPayAvailability(
  /** refusal (TERM-1, O3): Pay online is in test mode while the card terminal is live. */
  gateway: { provider: PaymentProvider; configured: boolean; refusal?: string | null },
  payUrl: string | null,
  amountKobo: number,
): { available: boolean; provider: PaymentProvider; reason: string | null } {
  const label = gatewayLabel(gateway.provider);
  const no = (reason: string) => ({ available: false, provider: gateway.provider, reason });
  if (!gateway.configured) {
    return no(`Card and bank transfer payment is not set up on this server (the ${label} keys are missing). Take cash, or ask the server administrator.`);
  }
  if (gateway.refusal) return no('Pay online is in test mode while the card terminal takes real money, so it is refused. Take cash.');
  if (!payUrl) return no('The pay page address (PASS_PAY_URL) is not set on this server. Take cash, or ask the server administrator.');
  if (amountKobo < gatewayMinKobo(gateway.provider)) {
    return no(`${label} takes at least ${nairaText(gatewayMinKobo(gateway.provider))}: this amount cannot be paid online. Take cash.`);
  }
  return { available: true, provider: gateway.provider, reason: null };
}

