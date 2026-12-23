import { Injectable } from '@nestjs/common';
import type { Payment, PaymentProvider } from '@prisma/client';
import { PaystackGateway } from '../paystack/paystack.gateway';
import { MonnifyGateway } from '../monnify/monnify.gateway';
import { PaystackTerminalGateway, type VerifiablePayment } from '../paystack/terminal.gateway';
import { onlineRefusedWhileLive } from './terminal-config';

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
export function paymentProviderSetting(raw: string | undefined): 'PAYSTACK' | 'MONNIFY' {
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
  /** TERM-1: the whole payment, not only our reference: a terminal payment is asked by its own request code. */
  verify(payment: VerifiablePayment): Promise<GatewayVerifyResult>;
}

@Injectable()
export class GatewayRegistry {
  constructor(
    private readonly paystack: PaystackGateway,
    private readonly monnify: MonnifyGateway,
    private readonly paystackTerminal: PaystackTerminalGateway,
  ) {}

  /** TERM-1: the card terminals, for a NEW terminal payment and the admin's settings. */
  terminal(): PaystackTerminalGateway {
    return this.paystackTerminal;
  }

  /** TERM-1 (O3): why a NEW Pay online (ticket or pass) is refused now, or null. */
  onlineRefusal(): string | null {
    return onlineRefusedWhileLive(process.env);
  }

  /** The gateway for NEW payments, from PAYMENT_PROVIDER. */
  current(): CardGateway {
    return this.of(paymentProviderSetting(process.env.PAYMENT_PROVIDER));
  }

  /**
   * The gateway that confirms THIS payment: its own provider, whatever the
   * setting says now. A payment with no provider (cash) has no gateway.
   */
  forPayment(payment: Pick<Payment, 'provider' | 'terminalMode'>): CardGateway {
    if (payment.provider === null) throw new Error('A cash payment has no gateway');
    // TERM-1: E-Parking Solution's Paystack business, another key. NEVER the checkout gateway below, which
    // would ask the wrong business. A payment made in the other mode (test or live) is never asked with
    // this mode's key: it counts as not configured, and stays as it is (SettlementService.gatewayOf).
    if (payment.provider === 'PAYSTACK_TERMINAL') {
      const terminal = this.paystackTerminal;
      return {
        provider: 'PAYSTACK_TERMINAL',
        isConfigured: () => terminal.isConfigured() && terminal.mode() === payment.terminalMode,
        initialize: async () => ({ outcome: 'refused', checkoutUrl: null, accessCode: null, gatewayReference: null, message: 'a terminal payment has no checkout' }),
        verify: (p) => terminal.verify(p),
      };
    }
    return this.of(payment.provider);
  }

  private of(provider: 'PAYSTACK' | 'MONNIFY'): CardGateway {
    if (provider === 'MONNIFY') {
      const monnify = this.monnify;
      return {
        provider: 'MONNIFY',
        isConfigured: () => monnify.isConfigured(),
        initialize: (request) => monnify.initialize(request),
        verify: (p) => monnify.verify(p.reference),
      };
    }
    // Paystack's own class is unchanged; this maps its answers to the shared shape.
    const paystack = this.paystack;
    return {
      provider: 'PAYSTACK',
      isConfigured: () => paystack.isConfigured(),
      initialize: async (request) => {
        const r = await paystack.initialize(request);
        return { outcome: r.outcome, checkoutUrl: r.authorizationUrl, accessCode: r.accessCode, gatewayReference: null, message: r.message };
      },
      verify: (p) => paystack.verify(p.reference),
    };
  }
}
