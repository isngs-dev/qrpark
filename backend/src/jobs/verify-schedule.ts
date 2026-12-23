/**
 * When the delayed Paystack checks run after a payment starts (tested in
 * verify-schedule.test.ts).
 *
 * Without a webhook (none is public yet), the single 20 s check left a
 * customer who finished paying at 25 s waiting up to 2 minutes for the sweep.
 * So the checkout gets several checks, ONLY inside the payment window: after
 * it, the sweep takes over. Each is an ordinary verify job, so each one moves
 * a payment only on Paystack's answer (SettlementService.verifyAndApply),
 * never on the timer that fired it.
 */

/** After an accepted checkout: about 20 s, then spaced out over the window. */
export const CHECKOUT_VERIFY_DELAYS_MS = [20_000, 45_000, 90_000, 150_000, 240_000];

/**
 * T8 (Sprint 4b fix): a CARD payment that ended ABANDONED or FAILED (a cancel
 * at the booth, the window, Paystack's failure) is still verified for this
 * long after it ended, by the delayed checks and the sweep: the customer may
 * still finish Paystack's checkout, and while the webhook cannot reach the
 * backend (T6) a verify is the only way that money is seen. Only Paystack's
 * SUCCESS changes anything (settlement: LATE_SUCCESS, or DUPLICATE).
 */
export const LATE_CHECK_MINUTES = 30;

/**
 * PAY-2 (condition B): Monnify's checkout lives 40 minutes (its "Checkout API"
 * page), longer than a short payment window plus LATE_CHECK_MINUTES. So an
 * ended MONNIFY payment is also late-checked until this long after it was
 * CREATED, whatever its window: a customer who pays at minute 35 of a
 * 1-minute window is still seen. Paystack is unchanged.
 */
export const MONNIFY_LATE_UNTIL_MINUTES = 45;

/**
 * PASS-2c: a PASS payment (either gateway) is never abandoned before this
 * long after it was created, and a new checkout for its period waits until
 * then (unless an admin stopped it). The same 45 minutes as Monnify's late
 * check, now for Paystack pass payments too.
 */
export const PASS_ONLINE_WINDOW_MINUTES = MONNIFY_LATE_UNTIL_MINUTES;

/**
 * PASS-2c: Paystack does not state how long the bank-transfer account of its
 * hosted checkout lives; its direct Charge API allows 15 minutes to 8 hours.
 * So an ENDED Paystack pass payment is still verified for this long after it
 * was created, once in each PAYSTACK_PASS_RECHECK_MINUTES (the sweep runs every 2).
 */
export const PAYSTACK_PASS_LATE_HOURS = 8;
export const PAYSTACK_PASS_RECHECK_MINUTES = 15;

/**
 * TERM-1: Paystack does not say how long a payment request pushed to the card
 * terminal can still be paid, nor how to cancel one. So an ENDED terminal
 * payment that was pushed is still verified for this long after it ended: at
 * every sweep for LATE_CHECK_MINUTES, then once in each
 * TERMINAL_RECHECK_MINUTES.
 */
export const TERMINAL_LATE_HOURS = 24;
export const TERMINAL_RECHECK_MINUTES = 15;

/** TERM-1: a terminal payment has no webhook at all, so it is asked sooner and more often inside the window. */
export const TERMINAL_VERIFY_DELAYS_MS = [15_000, 30_000, 45_000, 60_000, 90_000, 120_000, 180_000, 240_000];
/** TERM-1: "did the terminal receive it", after a push. For the screen only; delivered is never paid. */
export const TERMINAL_DELIVERY_DELAYS_MS = [3_000, 8_000];

/** When Paystack did not answer the start: ask within seconds first. */
export const UNKNOWN_START_VERIFY_MS = 3_000;

export function verifyDelays(outcome: 'accepted' | 'unknown', windowMinutes: number, every: readonly number[] = CHECKOUT_VERIFY_DELAYS_MS): number[] {
  const windowMs = windowMinutes * 60_000;
  const delays = outcome === 'unknown' ? [UNKNOWN_START_VERIFY_MS, ...every] : [...every];
  return delays.filter((delay) => delay < windowMs);
}
