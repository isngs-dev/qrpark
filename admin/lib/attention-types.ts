import type { PaymentMethod, Provider } from './reports-types';

/**
 * TRANSFER-1: "Transfers needing attention", as GET /admin/payments/attention
 * answers (docs/api.md). Money Monnify reports that we did not accept: a part,
 * over or mismatched amount, a method we did not offer, a reversal or a
 * rejected transfer. Never revenue; never PAID. There is no field for a token,
 * a checkout link or Monnify's own answer.
 */
export type AttentionReason = 'PART_PAYMENT' | 'OVER_PAYMENT' | 'AMOUNT_MISMATCH' | 'UNEXPECTED_METHOD' | 'REVERSED' | 'REJECTED' | 'PASS_CANCELLED';

export interface AttentionRow {
  id: string;
  reference: string;
  /** Null for a pass payment (PASS-1). */
  ticketNumber: string | null;
  /** PASS-1: the pass a pass payment is for; null for a ticket payment. */
  pass: { id: string; plate: string; holderName: string; periodSeq: number } | null;
  method: PaymentMethod;
  provider: Provider;
  status: string;
  feeKobo: number;
  createdAt: string;
  reason: AttentionReason;
  /** The backend's own words for the reason. */
  text: string;
  reportedAt: string;
  amountReceivedKobo: number | null;
  /** Null for a pass payment (no booth). */
  booth: { code: string; name: string } | null;
  operator: string;
  countedAsRevenue: false;
  handled: { at: string; by: string; note: string | null } | null;
}

export const ATTENTION_STATES = ['open', 'handled', 'all'] as const;
export type AttentionState = (typeof ATTENTION_STATES)[number];

/** The list to show: open unless the address asks for handled or all. */
export function attentionState(v: string | string[] | undefined): AttentionState {
  const s = Array.isArray(v) ? v[0] : v;
  return (ATTENTION_STATES as readonly string[]).includes(s ?? '') ? (s as AttentionState) : 'open';
}

export const ATTENTION_LABELS: Record<AttentionReason, string> = {
  PART_PAYMENT: 'Part payment',
  OVER_PAYMENT: 'Over payment',
  AMOUNT_MISMATCH: 'Amount does not match',
  UNEXPECTED_METHOD: 'Method we did not offer',
  REVERSED: 'Reversed',
  REJECTED: 'Transfer rejected',
  PASS_CANCELLED: 'Pass cancelled before payment',
};

export const MAX_NOTE = 500;
