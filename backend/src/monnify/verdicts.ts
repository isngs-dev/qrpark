import { nairaToKobo } from './money';

/**
 * PAY-2: pure Monnify decisions, tested in verdicts.test.ts. No I/O. Written
 * new; every fact is from developers.monnify.com (the API reference's OpenAPI
 * file, "Checkout API", "Verify Transactions", "Webhooks", "Going Live").
 */

/** The only base this build talks to. Live is refused until a separate reviewed change. */
export const MONNIFY_SANDBOX_BASE = 'https://sandbox.monnify.com';
/** Monnify's live base (Going Live). Named only so the guard can refuse it. */
export const MONNIFY_LIVE_BASE = 'https://api.monnify.com';
/** The sandbox checkout host, from the docs' checkoutUrl example. The live host is not documented. */
export const MONNIFY_SANDBOX_CHECKOUT_HOST = 'sandbox.sdk.monnify.com';
/** Monnify's minimum amount: N20 (the init-transaction request schema). */
export const MONNIFY_MIN_KOBO = 2_000;

/** Refuses any base but the sandbox. The live base is named in the message. */
export function assertSandboxBase(base: string): void {
  if (base !== MONNIFY_SANDBOX_BASE) {
    throw new Error(
      base === MONNIFY_LIVE_BASE
        ? 'The Monnify LIVE base URL is refused. Only the sandbox is allowed until go-live is approved.'
        : 'Only the Monnify sandbox base URL is allowed.',
    );
  }
}

/**
 * A Monnify API key that is not a sandbox one. Sandbox keys start MK_TEST_
 * (the API reference's public test key and every sandbox example); live keys
 * appear as MK_PROD_. Anything that is not MK_TEST_ is refused (fail closed).
 * The SECRET key has no documented format, so it is not classified: the
 * sandbox base and the MK_TEST_ API key are the guards.
 */
export function isSandboxApiKey(apiKey: string | undefined): boolean {
  return typeof apiKey === 'string' && /^MK_TEST_[A-Z0-9]+$/.test(apiKey.trim());
}

/** The server refuses to start with a non-sandbox Monnify API key set. */
export function assertNotLiveMonnifyKey(apiKey: string | undefined): void {
  if (apiKey && apiKey.trim() && !isSandboxApiKey(apiKey)) {
    throw new Error(
      apiKey.trim().startsWith('MK_PROD_')
        ? 'MONNIFY_API_KEY is a LIVE key (MK_PROD_). Only sandbox keys are allowed until go-live is approved.'
        : 'MONNIFY_API_KEY is not a sandbox key (it must start MK_TEST_).',
    );
  }
}

/**
 * The checkout link Monnify returned is on the sandbox checkout host: https,
 * port 443, no user part, the exact host (case-insensitive). Read from the
 * raw string: the link contains '|' (MNFY|...), which some URL parsers reject.
 */
export function isSandboxCheckoutUrl(url: unknown): boolean {
  if (typeof url !== 'string' || /[\s\\]/.test(url)) return false;
  const m = /^https:\/\/([^/?#]*)(?:[/?#]|$)/i.exec(url);
  if (!m) return false;
  const authority = m[1];
  if (authority.includes('@')) return false;
  const hostPort = /^([^:]+)(?::(\d+))?$/.exec(authority);
  if (!hostPort) return false;
  if (hostPort[2] !== undefined && hostPort[2] !== '443') return false;
  return hostPort[1].toLowerCase() === MONNIFY_SANDBOX_CHECKOUT_HOST;
}

/**
 * TRANSFER-1: the ONE set of methods every Monnify checkout offers (decision
 * of 2026-12-09): card and bank transfer, the customer chooses. Never USSD or
 * PHONE_NUMBER.
 */
export const MONNIFY_CHECKOUT_METHODS = ['CARD', 'ACCOUNT_TRANSFER'] as const;

/**
 * The echoed enabledPaymentMethod is exactly the set we asked for: the same
 * members, any order, no repeats, nothing added or missing.
 */
export function sameMethodSet(echoed: unknown, sent: readonly string[]): boolean {
  if (!Array.isArray(echoed) || echoed.length !== sent.length) return false;
  if (!echoed.every((m) => typeof m === 'string')) return false;
  const seen = new Set(echoed as string[]);
  return seen.size === sent.length && sent.every((m) => seen.has(m));
}

/** What init-transaction must echo for us to hand its checkout to the booth. */
export function initEchoMatches(
  sentReference: string,
  body: Record<string, unknown> | undefined,
  sentMethods: readonly string[] = MONNIFY_CHECKOUT_METHODS,
): boolean {
  return (
    !!body &&
    body.paymentReference === sentReference &&
    isSandboxApiKey(typeof body.apiKey === 'string' ? body.apiKey : undefined) &&
    isSandboxCheckoutUrl(body.checkoutUrl) &&
    sameMethodSet(body.enabledPaymentMethod, sentMethods)
  );
}

/**
 * The ONLY Monnify answer that may make a payment SUCCESS: paymentStatus
 * exactly PAID, our own reference, amountPaid EXACTLY our amount in kobo,
 * in NGN. PARTIALLY_PAID, OVERPAID, PENDING, FAILED, REVERSED, EXPIRED and
 * anything unknown are never PAID; nor is a PAID with any other amount.
 */
export function monnifyPaid(payment: { reference: string; amountKobo: number }, answer: Record<string, unknown>): boolean {
  return (
    answer.paymentStatus === 'PAID' &&
    answer.paymentReference === payment.reference &&
    nairaToKobo(answer.amountPaid) === payment.amountKobo &&
    answer.currency === 'NGN'
  );
}

export type MonnifyKind = 'success' | 'failed' | 'abandoned' | 'pending';

/**
 * How a verified answer moves a PENDING payment (it never makes one PAID by
 * itself: success still goes through monnifyPaid in the settlement).
 *   PAID              success (then the amount and reference are checked)
 *   FAILED            failed
 *   EXPIRED           abandoned: the 40-minute checkout ended unpaid
 *   anything else     pending (PENDING, PARTIALLY_PAID, OVERPAID, REVERSED,
 *                     unknown): never paid; ends ABANDONED at the window
 */
export function monnifyKind(paymentStatus: unknown): MonnifyKind {
  if (paymentStatus === 'PAID') return 'success';
  if (paymentStatus === 'FAILED') return 'failed';
  if (paymentStatus === 'EXPIRED') return 'abandoned';
  return 'pending';
}

/** Statuses that need a person's attention: money moved but is not ours to accept. */
export function monnifyAlarm(paymentStatus: unknown): boolean {
  return paymentStatus === 'PARTIALLY_PAID' || paymentStatus === 'OVERPAID' || paymentStatus === 'REVERSED';
}

/** What we store of Monnify's answer: these fields only, never card details. */
const STORED = ['paymentStatus', 'amountPaid', 'totalPayable', 'paymentReference', 'transactionReference', 'paidOn', 'paymentMethod', 'currency'];

export function monnifyStorable(answer: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of STORED) if (key in answer) kept[key] = answer[key];
  return kept;
}

// ---------------------------------------------------------------- TRANSFER-1

/** Our method for Monnify's paymentMethod word: only the two we offer. */
const OFFERED: Record<string, 'CARD' | 'TRANSFER'> = { CARD: 'CARD', ACCOUNT_TRANSFER: 'TRANSFER' };

/**
 * The method a Monnify payment is confirmed as, from Monnify's own
 * paymentMethod in the VERIFY answer, or null when it is one we did not offer
 * for this payment (USSD, PHONE_NUMBER, CASH, anything else) or unreadable.
 * An ONLINE payment was offered card and transfer; a payment started before
 * TRANSFER-1 as CARD was offered card only.
 */
export function monnifyConfirmedMethod(
  started: 'ONLINE' | 'CARD' | 'TRANSFER' | 'CASH' | 'TERMINAL',
  answer: Record<string, unknown>,
): 'CARD' | 'TRANSFER' | null {
  const word = answer.paymentMethod;
  if (typeof word !== 'string' || !Object.prototype.hasOwnProperty.call(OFFERED, word)) return null;
  const method = OFFERED[word];
  if (started === 'ONLINE') return method;
  if (started === 'CARD') return method === 'CARD' ? 'CARD' : null;
  return null;
}

export type AttentionReason = 'PART_PAYMENT' | 'OVER_PAYMENT' | 'AMOUNT_MISMATCH' | 'UNEXPECTED_METHOD' | 'REVERSED';

/**
 * TRANSFER-1 (condition 1): Monnify reports money that is NOT ours to accept.
 * Null when there is nothing to flag: no money received, or a clean PAID of
 * our exact amount by a method we offered. Never makes anything PAID.
 *
 *   PARTIALLY_PAID / OVERPAID      PART_PAYMENT / OVER_PAYMENT
 *   REVERSED                       REVERSED
 *   PAID, the rule fails           by amountPaid: less PART, more OVER,
 *                                  else (currency, reference) AMOUNT_MISMATCH
 *   PAID, the rule holds, but a    UNEXPECTED_METHOD
 *   method we did not offer
 *   anything else with amountPaid  by amountPaid as above
 *   above zero
 */
export function monnifyAttention(
  payment: { reference: string; amountKobo: number; method: 'ONLINE' | 'CARD' | 'TRANSFER' | 'CASH' | 'TERMINAL' },
  answer: Record<string, unknown>,
): { reason: AttentionReason; amountPaidKobo: number | null } | null {
  const paid = nairaToKobo(answer.amountPaid);
  const byAmount = (): AttentionReason =>
    paid === null ? 'AMOUNT_MISMATCH' : paid < payment.amountKobo ? 'PART_PAYMENT' : paid > payment.amountKobo ? 'OVER_PAYMENT' : 'AMOUNT_MISMATCH';
  const flag = (reason: AttentionReason) => ({ reason, amountPaidKobo: paid });
  const status = answer.paymentStatus;
  if (status === 'PARTIALLY_PAID') return flag('PART_PAYMENT');
  if (status === 'OVERPAID') return flag('OVER_PAYMENT');
  if (status === 'REVERSED') return flag('REVERSED');
  if (status === 'PAID') {
    if (!monnifyPaid(payment, answer)) return flag(byAmount());
    return monnifyConfirmedMethod(payment.method, answer) === null ? flag('UNEXPECTED_METHOD') : null;
  }
  return paid !== null && paid > 0 ? flag(byAmount()) : null;
}

/** What each attention reason tells the admin (portal and log). */
export const ATTENTION_TEXT: Record<AttentionReason | 'REJECTED' | 'PASS_CANCELLED', string> = {
  PART_PAYMENT: 'Monnify reports less money received than the ticket fee; never PAID. Refund it by hand.',
  OVER_PAYMENT: 'Monnify reports more money received than the ticket fee; never PAID. Refund it by hand.',
  AMOUNT_MISMATCH: 'Monnify reports money received that does not match the ticket fee or currency; never PAID. Refund it by hand.',
  UNEXPECTED_METHOD: 'Monnify reports money received by a method we did not offer; confirm with Monnify, then settle or refund by hand.',
  REVERSED: 'Monnify reports this payment reversed; never PAID. Check it in the Monnify dashboard.',
  REJECTED: 'Monnify rejected a transfer to this payment\'s account (its signed REJECTED_PAYMENT notice); never PAID. Check it in the Monnify dashboard.',
  // PASS-1: the money was taken for a pass cancelled meanwhile: kept here, never PAID, never lost.
  PASS_CANCELLED: 'Monnify confirmed a payment for a pass that was cancelled; never PAID. Refund it in the Monnify dashboard.',
};
