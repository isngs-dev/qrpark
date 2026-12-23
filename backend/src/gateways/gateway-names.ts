/**
 * PAY-2: a payment's gateway as a person looks it up, for logs, report notes
 * and the attention list. TERM-1: the card terminals belong to E-Parking
 * Solution, another Paystack business with its own dashboard.
 */
export function gatewayName(provider: string | null | undefined): string {
  if (provider === 'MONNIFY') return 'Monnify';
  return provider === 'PAYSTACK_TERMINAL' ? 'E-Parking Solution Paystack' : 'Paystack';
}
