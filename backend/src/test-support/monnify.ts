import type { INestApplication } from '@nestjs/common';
import { MonnifyGateway } from '../monnify/monnify.gateway';
import type { GatewayInitResult, GatewayVerifyResult } from '../gateways/payment-gateway';

/**
 * PAY-2: a fake Monnify for every test, installed over the app's own
 * MonnifyGateway instance (as test-support/paystack.ts does for Paystack), so
 * nothing can reach the network. The real adapter's HTTP is tested on its own
 * in monnify/monnify.gateway.test.ts.
 */

export interface FakeMonnify {
  initCalls: Array<{ reference: string; amountKobo: number; description?: string }>;
  verifyCalls: string[];
  onInitialize: (request: { reference: string; amountKobo: number }) => GatewayInitResult;
  /** Per-reference verify answers. Default: PENDING. */
  verifyAnswers: Map<string, GatewayVerifyResult>;
  configured: boolean;
}

export const MONNIFY_CHECKOUT_PREFIX = 'https://sandbox.sdk.monnify.com/checkout/MNFY|';

export function acceptedMonnifyInit(request: { reference: string }): GatewayInitResult {
  return {
    outcome: 'accepted',
    checkoutUrl: `${MONNIFY_CHECKOUT_PREFIX}${request.reference.slice(-6)}`,
    accessCode: null,
    gatewayReference: `MNFY|${request.reference.slice(-6)}`,
    message: 'ok',
  };
}

/** What Monnify's query answers for a payment, with any field overridden. */
export function monnifyAnswer(reference: string, amountKobo: number, over: Record<string, unknown> = {}): GatewayVerifyResult {
  const naira = `${Math.floor(amountKobo / 100)}.${String(amountKobo % 100).padStart(2, '0')}`;
  const data: Record<string, unknown> = {
    paymentReference: reference,
    transactionReference: `MNFY|${reference.slice(-6)}`,
    paymentStatus: 'PAID',
    amountPaid: naira,
    totalPayable: naira,
    currency: 'NGN',
    paymentMethod: 'CARD',
    cardDetails: { maskedPan: '411111******1111', last4: '1111' },
    ...over,
  };
  const kind = data.paymentStatus === 'PAID' ? 'success' : data.paymentStatus === 'FAILED' ? 'failed' : data.paymentStatus === 'EXPIRED' ? 'abandoned' : 'pending';
  return { kind, data, message: String(data.paymentStatus) };
}

export function installFakeMonnify(app: INestApplication): FakeMonnify {
  const gateway = app.get(MonnifyGateway);
  const fake: FakeMonnify = {
    initCalls: [],
    verifyCalls: [],
    onInitialize: acceptedMonnifyInit,
    verifyAnswers: new Map(),
    configured: true,
  };
  gateway.isConfigured = () => fake.configured;
  gateway.initialize = async (request) => {
    // PASS-2: the description only when given (a ticket's checkout records exactly what it did before).
    fake.initCalls.push({ reference: request.reference, amountKobo: request.amountKobo, ...(request.description !== undefined ? { description: request.description } : {}) });
    return fake.onInitialize(request);
  };
  gateway.verify = async (reference) => {
    fake.verifyCalls.push(reference);
    return fake.verifyAnswers.get(reference) ?? { kind: 'pending', data: null, message: 'PENDING' };
  };
  return fake;
}
