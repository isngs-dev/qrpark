import { Injectable } from '@nestjs/common';
import type { PaymentProvider } from '@prisma/client';
import { PaystackGateway } from '../paystack/paystack.gateway';
import { MonnifyGateway } from '../monnify/monnify.gateway';

/**
 * PAY-2: the card gateways behind one server setting. Written new.
 *
 *   PAYMENT_PROVIDER=paystack|monnify   (default paystack)
 *
 * The setting picks the gateway for NEW card payments only. Every payment
 * stores its own provider (payment.provider, never changed), and every
 * confirmation - the delayed checks, the sweep, the late check, cancel, the
 * window, the webhooks - goes through THAT payment's gateway, via
 * forPayment(). No other code holds a gateway (gateway-callers.test.ts).
 *
 * PASS-2c (owner, 2026-12-12): a pass payment follows the setting too
 * (current()), as a ticket's does; PASS-2a's "always Monnify" is gone.
 */

/**
 * TERM-1: card terminal payments (PAYSTACK_TERMINAL) are a second way to pay,
 * never the value of PAYMENT_PROVIDER: the setting stays paystack or monnify.
 */

/** The value the server runs with. Anything but paystack or monnify stops the server from starting. */
export function paymentProviderSetting(raw: string | undefined): PaymentProvider {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'paystack') return 'PAYSTACK';
  if (value === 'monnify') return 'MONNIFY';
  throw new Error('PAYMENT_PROVIDER must be "paystack" or "monnify".');
}

/**
 * Start a checkout.
 * accepted  the gateway created it; here is the checkout.
 * refused   a clear "no" (or an answer that did not echo what we sent): no
 *           charge exists and none can appear.
 * unknown   timeout, network failure, 5xx or an unreadable answer: the gateway
 *           MAY have created it. Never treated as a refusal.
 */
export interface GatewayInitResult {
  outcome: 'accepted' | 'refused' | 'unknown';
  checkoutUrl: string | null;
  /** Paystack's access code; null for Monnify. */
  accessCode: string | null;
  /** Monnify's transactionReference; null for Paystack. */
  gatewayReference: string | null;
  message: string;
}

/**
 * How a transaction stands, in the gateway's own words mapped to ours.
 * success means "the gateway says paid": the amount, reference and currency
 * are still checked in the settlement before anything is marked PAID.
 */
export interface GatewayVerifyResult {
  kind: 'success' | 'failed' | 'abandoned' | 'pending' | 'not_found' | 'unknown';
  data: Record<string, unknown> | null;
  message: string;
}

export interface CardGateway {
  readonly provider: PaymentProvider;
  isConfigured(): boolean;
  /**
   * PASS-2c: channels is Paystack's list of checkout channels for a pass
   * (card and bank_transfer). Monnify's checkout always offers its own card +
   * account transfer and ignores it.
   */
  initialize(request: { reference: string; amountKobo: number; email: string; description?: string; channels?: readonly string[] }): Promise<GatewayInitResult>;
  verify(reference: string): Promise<GatewayVerifyResult>;
}

const TERMINAL_NOT_CONFIGURED: CardGateway = {
  provider: 'PAYSTACK_TERMINAL',
  isConfigured: () => false,
  initialize: async () => ({ outcome: 'refused', checkoutUrl: null, accessCode: null, gatewayReference: null, message: 'not configured' }),
  verify: async () => ({ kind: 'unknown', data: null, message: 'not configured' }),
};

@Injectable()
export class GatewayRegistry {
  constructor(
    private readonly paystack: PaystackGateway,
    private readonly monnify: MonnifyGateway,
  ) {}

  /** The gateway for NEW payments, from PAYMENT_PROVIDER. */
  current(): CardGateway {
    return this.of(paymentProviderSetting(process.env.PAYMENT_PROVIDER));
  }

  /**
   * The gateway that confirms THIS payment: its own provider, whatever the
   * setting says now. A payment with no provider (cash) has no gateway.
   */
  forPayment(payment: { provider: PaymentProvider | null }): CardGateway {
    if (payment.provider === null) throw new Error('A cash payment has no gateway');
    return this.of(payment.provider);
  }

  private of(provider: PaymentProvider): CardGateway {
    if (provider === 'MONNIFY') return this.monnify;
    // TERM-1: E-Parking Solution's Paystack business, another key. NEVER the checkout gateway below,
    // which would ask the wrong business. Until its own gateway is wired it is not configured, and a
    // payment of an unconfigured gateway stays as it is (SettlementService.gatewayOf).
    if (provider === 'PAYSTACK_TERMINAL') return TERMINAL_NOT_CONFIGURED;
    // Paystack's own class is unchanged; this maps its answers to the shared shape.
    const paystack = this.paystack;
    return {
      provider: 'PAYSTACK',
      isConfigured: () => paystack.isConfigured(),
      initialize: async (request) => {
        const r = await paystack.initialize(request);
        return { outcome: r.outcome, checkoutUrl: r.authorizationUrl, accessCode: r.accessCode, gatewayReference: null, message: r.message };
      },
      verify: (reference) => paystack.verify(reference),
    };
  }
}
