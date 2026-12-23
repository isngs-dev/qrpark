/**
 * TERM-1: Paystack's verify answer for a card terminal payment (GET
 * /paymentrequest/verify/:code), judged. Pure, no I/O; tested in
 * terminal-verdicts.test.ts. Written new.
 *
 * Source (read 2026-12-23): https://paystack.com/docs/api/payment-request/ and
 * https://paystack.com/docs/terminal/push-payment-requests/ : data.id,
 * data.request_code, data.offline_reference, data.status ("pending",
 * "success", "failed", "draft"), data.paid, data.amount (kobo),
 * data.pending_amount, data.currency, data.domain ("test" or "live").
 *
 * THE RULE: PAID only when the answer is about OUR request (code, id, offline
 * reference), in the payment's own mode, says paid AND success, and the money
 * is exactly our kobo in NGN with nothing pending. What Paystack does after a
 * decline or a cancel on the terminal is not documented, so anything we do not
 * recognise - a missing field, a number sent as text, a word we do not know,
 * two fields that disagree - is "unknown": nothing changes and we ask again.
 * Unknown is never paid and never ends a payment.
 */

export type TerminalMode = 'test' | 'live';

/** The payment's own columns the answer is held against. */
export interface TerminalPaymentRow {
  amountKobo: number;
  gatewayReference: string | null;
  terminalRequestId: string | null;
  terminalOfflineRef: string | null;
  terminalMode: string | null;
}

export type TerminalAttention = { reason: 'PART_PAYMENT' | 'OVER_PAYMENT' | 'AMOUNT_MISMATCH'; amountPaidKobo: number | null };

const wholeKobo = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
const absent = (value: unknown): boolean => value === undefined || value === null;

/** The answer is about this payment's own request, in this payment's own mode. */
export function terminalAnswerIsOurs(payment: TerminalPaymentRow, answer: Record<string, unknown>): boolean {
  return (
    payment.gatewayReference !== null &&
    payment.terminalRequestId !== null &&
    payment.terminalOfflineRef !== null &&
    answer.request_code === payment.gatewayReference &&
    (typeof answer.id === 'number' || typeof answer.id === 'string') &&
    String(answer.id) === payment.terminalRequestId &&
    answer.offline_reference === payment.terminalOfflineRef &&
    (payment.terminalMode === 'test' || payment.terminalMode === 'live') &&
    answer.domain === payment.terminalMode
  );
}

/** Every field we read has the type it should have. A malformed answer decides nothing. */
function readable(answer: Record<string, unknown>): boolean {
  return (
    typeof answer.paid === 'boolean' &&
    typeof answer.status === 'string' &&
    wholeKobo(answer.amount) &&
    typeof answer.currency === 'string' &&
    (absent(answer.pending_amount) || wholeKobo(answer.pending_amount)) &&
    (absent(answer.amount_paid) || wholeKobo(answer.amount_paid))
  );
}

/** The ONLY answer that may make a terminal payment SUCCESS. */
export function terminalPaid(payment: TerminalPaymentRow, answer: Record<string, unknown>): boolean {
  return (
    terminalAnswerIsOurs(payment, answer) &&
    readable(answer) &&
    answer.paid === true &&
    answer.status === 'success' &&
    answer.amount === payment.amountKobo &&
    answer.currency === 'NGN' &&
    (absent(answer.pending_amount) || answer.pending_amount === 0) &&
    (absent(answer.amount_paid) || answer.amount_paid === payment.amountKobo)
  );
}

export type TerminalKind = 'success' | 'failed' | 'pending' | 'unknown';

/**
 * How an answer moves a PENDING payment (it never makes one PAID by itself:
 * success still goes through terminalPaid in the settlement).
 *   paid and success     success (then the money is checked)
 *   failed, not paid     failed
 *   pending, not paid    pending: waits, or ends at the window
 *   anything else        unknown: nothing changes
 */
export function terminalKind(payment: TerminalPaymentRow, answer: Record<string, unknown>): TerminalKind {
  if (!terminalAnswerIsOurs(payment, answer) || !readable(answer)) return 'unknown';
  if (answer.paid === true) return answer.status === 'success' ? 'success' : 'unknown';
  if (answer.status === 'failed') return 'failed';
  if (answer.status === 'pending') return 'pending';
  return 'unknown';
}

/**
 * Money Paystack reports on OUR request that is not ours to accept: the
 * attention list. Null when nothing was paid, when it is exactly right, and
 * when the answer is unknown (a mark is final, so a malformed answer never
 * makes one). Never makes anything PAID.
 */
export function terminalAttention(payment: TerminalPaymentRow, answer: Record<string, unknown>): TerminalAttention | null {
  const kind = terminalKind(payment, answer);
  if (kind === 'unknown' || terminalPaid(payment, answer)) return null;
  const due = payment.amountKobo;
  const byAmount = (paid: number): TerminalAttention => ({
    reason: paid < due ? 'PART_PAYMENT' : paid > due ? 'OVER_PAYMENT' : 'AMOUNT_MISMATCH',
    amountPaidKobo: paid,
  });
  const amount = answer.amount as number;
  // What was paid, in the answer's own words: amount_paid, else amount less what is still pending.
  const paid = wholeKobo(answer.amount_paid)
    ? answer.amount_paid
    : wholeKobo(answer.pending_amount) && answer.pending_amount <= amount
      ? amount - answer.pending_amount
      : null;
  if (kind === 'success') {
    if (answer.currency !== 'NGN') return { reason: 'AMOUNT_MISMATCH', amountPaidKobo: null };
    return byAmount(paid ?? amount);
  }
  // Not paid in full, but some money arrived.
  return paid !== null && paid > 0 ? byAmount(paid) : null;
}

/**
 * What Paystack answered when the request was made, or null when it is not
 * the request we asked for: exactly our kobo, NGN, our mode, not already paid,
 * and a code, an id and an offline reference we can store. Null: never pushed.
 */
export function terminalRequestOf(
  answer: Record<string, unknown> | null,
  amountKobo: number,
  mode: TerminalMode,
): { code: string; id: string; offlineRef: string } | null {
  if (!answer) return null;
  const { request_code: code, id, offline_reference: offlineRef } = answer;
  if (typeof code !== 'string' || !/^PRQ_[A-Za-z0-9]+$/.test(code)) return null;
  if (!(typeof id === 'number' && Number.isSafeInteger(id)) && !(typeof id === 'string' && /^\d+$/.test(id))) return null;
  if (typeof offlineRef !== 'string' || !/^\S{1,100}$/.test(offlineRef)) return null;
  if (answer.amount !== amountKobo || answer.currency !== 'NGN' || answer.domain !== mode || answer.paid === true) return null;
  return { code, id: String(id), offlineRef };
}

/** What is stored of an answer: these fields only. Never the offline reference, the customer or a card. */
const STORED = ['id', 'request_code', 'status', 'paid', 'paid_at', 'amount', 'pending_amount', 'amount_paid', 'currency', 'domain'];

export function terminalStorable(answer: Record<string, unknown>): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const key of STORED) if (key in answer) kept[key] = answer[key];
  return kept;
}
