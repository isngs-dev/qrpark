/**
 * Pure Paystack decisions, tested in verdicts.test.ts. No I/O.
 *
 * The window rule is adapted from eparking backend/src/paystack/abandoned.ts:
 * Paystack's verify says "abandoned" for a checkout the customer has not
 * FINISHED, including while they are still on the page, so "abandoned" alone
 * never ends a payment. Only the site's payment window does, counted from the
 * payment's own created_at (backend time) with the same strict comparison
 * everywhere.
 */

/** True when the payment is strictly older than the window. A future date is never old. */
export function windowExpired(createdAt: Date, now: Date, windowMinutes: number): boolean {
  const cutoff = now.getTime() - windowMinutes * 60_000;
  return createdAt.getTime() < cutoff;
}

/**
 * Paystack must report exactly our amount, as integer kobo, in NGN, before a
 * payment can become SUCCESS. A mismatch issues no ticket.
 */
export function amountMatches(payment: { amountKobo: number }, payload: Record<string, unknown>): boolean {
  return (
    typeof payload.amount === 'number' &&
    Number.isInteger(payload.amount) &&
    payload.amount === payment.amountKobo &&
    payload.currency === 'NGN'
  );
}

export type PaystackMode = 'test' | 'not configured';

/** For the Admin Portal, read-only. No other key gets this far: see assertPaystackTestKey. */
export function paystackMode(secretKey: string | undefined): PaystackMode {
  return secretKey && secretKey.trim().startsWith('sk_test_') ? 'test' : 'not configured';
}

/**
 * Test keys only until go-live is approved (CLAUDE.md). An allow-list, not a
 * list of bad prefixes: empty, or a test secret key (sk_test_...). Anything
 * else (sk_live_, a restricted rk_live_ or rk_test_, a public key, a typo)
 * stops the backend from starting. The message never holds the value.
 */
export function assertPaystackTestKey(secretKey: string | undefined): void {
  const key = secretKey?.trim();
  if (key && !/^sk_test_\S+$/.test(key)) {
    throw new Error(
      'PAYSTACK_SECRET_KEY is not a Paystack TEST secret key (sk_test_...). Live and restricted keys are refused until go-live is approved.',
    );
  }
}

/** Paystack's own paid time from its payload. Stored for reconciliation; never used for validity. */
export function paystackPaidAt(payload: Record<string, unknown>): Date | null {
  const raw = payload.paid_at ?? payload.paidAt;
  if (typeof raw !== 'string') return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}
