/**
 * PASS-2c: Paystack's verify answer for a PASS payment, judged. Pure, no I/O;
 * tested in pass-verdicts.test.ts. Written new.
 *
 * Source (read 2026-12-12/14 in Paystack's own API reference):
 *   https://paystack.com/docs/api/transaction/  Initialize: "Amount should be
 *     in the subunit of the supported currency"; channels: "card", "bank",
 *     "apple_pay", "ussd", "qr", "mobile_money", "bank_transfer", "eft",
 *     "capitec_pay", "payattitude". Verify: data.status, data.reference,
 *     data.amount, data.currency, data.channel, data.requested_amount.
 *   https://paystack.com/docs/api/  Supported currencies: NGN, Kobo,
 *     transaction minimum "₦ 50.00".
 *
 * A pass payment is PAID on Paystack only when its verify answer says
 * status "success" for OUR reference, amount EXACTLY our kobo, currency NGN,
 * requested_amount (when Paystack sends it) exactly our kobo too - an amount
 * above it means Paystack's fee was passed to the customer, which we do not
 * accept - and a channel we offered (card or bank_transfer). A ticket
 * payment keeps its own rule (verdicts.ts amountMatches): unchanged.
 */

/** What a pass checkout offers on Paystack: card and bank transfer, nothing else. */
export const PAYSTACK_PASS_CHANNELS = ['card', 'bank_transfer'] as const;

/** Paystack's documented NGN transaction minimum, ₦50.00, in kobo. */
export const PAYSTACK_MIN_KOBO = 5_000;

/** Paystack's channel word to our method; null for any channel we did not offer. */
export function paystackPassMethod(answer: Record<string, unknown>): 'CARD' | 'TRANSFER' | null {
  if (answer.channel === 'card') return 'CARD';
  if (answer.channel === 'bank_transfer') return 'TRANSFER';
  return null;
}

/** The amount rule: success, our reference, our exact kobo, NGN, and requested_amount (if sent) our exact kobo. */
export function paystackPassPaid(payment: { reference: string; amountKobo: number }, answer: Record<string, unknown>): boolean {
  const requested = answer.requested_amount;
  return (
    answer.status === 'success' &&
    answer.reference === payment.reference &&
    typeof answer.amount === 'number' &&
    Number.isInteger(answer.amount) &&
    answer.amount === payment.amountKobo &&
    answer.currency === 'NGN' &&
    (requested === undefined || requested === null || requested === payment.amountKobo)
  );
}

export type PaystackAttention = { reason: 'PART_PAYMENT' | 'OVER_PAYMENT' | 'AMOUNT_MISMATCH' | 'UNEXPECTED_METHOD' | 'REVERSED'; amountPaidKobo: number | null };

/**
 * Money Paystack reports for a pass payment that is NOT ours to accept: the
 * attention list. Null when there is nothing to flag (no money, or a clean
 * success by a channel we offered). Never makes anything PAID.
 */
export function paystackPassAttention(payment: { reference: string; amountKobo: number }, answer: Record<string, unknown>): PaystackAttention | null {
  const paid = typeof answer.amount === 'number' && Number.isInteger(answer.amount) && answer.amount >= 0 ? answer.amount : null;
  if (answer.status === 'reversed') return { reason: 'REVERSED', amountPaidKobo: paid };
  if (answer.status !== 'success') return null;
  if (!paystackPassPaid(payment, answer)) {
    const reason =
      paid === null || answer.currency !== 'NGN' || answer.reference !== payment.reference
        ? 'AMOUNT_MISMATCH'
        : paid < payment.amountKobo
          ? 'PART_PAYMENT'
          : paid > payment.amountKobo
            ? 'OVER_PAYMENT'
            : 'AMOUNT_MISMATCH';
    return { reason, amountPaidKobo: paid };
  }
  return paystackPassMethod(answer) === null ? { reason: 'UNEXPECTED_METHOD', amountPaidKobo: paid } : null;
}
