import { Injectable, Logger } from '@nestjs/common';
import type { CardGateway, GatewayInitResult, GatewayVerifyResult } from '../gateways/payment-gateway';
import { koboToNairaLiteral } from './money';
import { MONNIFY_CHECKOUT_METHODS, MONNIFY_MIN_KOBO, MONNIFY_SANDBOX_BASE, assertSandboxBase, initEchoMatches, isSandboxApiKey, monnifyAlarm, monnifyKind } from './verdicts';

/**
 * PAY-2: the three calls this app makes to Monnify, sandbox only. Written
 * new, after developers.monnify.com ("Checkout API", the API reference, "Verify
 * Transactions"). Global fetch, as paystack.gateway.ts: three HTTP calls do not
 * justify an SDK. The direct card-charge endpoint is never used (it needs
 * PCI-DSS; we never touch a card number or PIN).
 *
 *   POST /api/v1/auth/login               Basic base64(apiKey:secretKey) -> a
 *                                         bearer token valid 3600 s; cached and
 *                                         renewed 5 minutes early, or once on a 401
 *   POST /api/v1/merchant/transactions/init-transaction
 *   GET  /api/v2/merchant/transactions/query?paymentReference=...
 *
 * NOTHING HERE IS LOGGED but our reference and a short reason: never the
 * keys, the bearer, the checkout link or Monnify's answer.
 */

const TIMEOUT_MS = 15_000;
/** Renew the bearer this long before Monnify says it expires. */
const RENEW_EARLY_MS = 5 * 60_000;

type Fetch = typeof fetch;

@Injectable()
export class MonnifyGateway implements Omit<CardGateway, 'verify'> {
  readonly provider = 'MONNIFY' as const;
  private readonly logger = new Logger(MonnifyGateway.name);
  private bearer: { value: string; expiresAt: number } | null = null;

  /** Overridden by the adapter tests (a fake Monnify); never by the app. */
  http: Fetch = (...args) => fetch(...args);
  /** The clock, for the bearer's expiry. */
  now: () => number = () => Date.now();

  private readonly base = MONNIFY_SANDBOX_BASE;

  constructor() {
    assertSandboxBase(this.base);
  }

  private get apiKey() {
    return process.env.MONNIFY_API_KEY?.trim() || undefined;
  }
  private get secretKey() {
    return process.env.MONNIFY_SECRET_KEY?.trim() || undefined;
  }
  private get contractCode() {
    return process.env.MONNIFY_CONTRACT_CODE?.trim() || undefined;
  }
  private get redirectUrl() {
    return process.env.MONNIFY_REDIRECT_URL?.trim() || undefined;
  }

  /** All four set, and the API key a sandbox one. */
  isConfigured(): boolean {
    return !!(this.secretKey && this.contractCode && this.redirectUrl && isSandboxApiKey(this.apiKey));
  }

  /** A valid bearer, logging in when there is none or it is about to expire. Null when Monnify did not give one. */
  private async token(force = false): Promise<string | null> {
    if (!force && this.bearer && this.now() < this.bearer.expiresAt - RENEW_EARLY_MS) return this.bearer.value;
    this.bearer = null;
    const basic = Buffer.from(`${this.apiKey ?? ''}:${this.secretKey ?? ''}`).toString('base64');
    let response: Response;
    try {
      response = await this.http(`${this.base}/api/v1/auth/login`, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    try {
      const parsed = (await response.json()) as { requestSuccessful?: boolean; responseBody?: { accessToken?: unknown; expiresIn?: unknown } };
      const value = parsed.responseBody?.accessToken;
      const seconds = parsed.responseBody?.expiresIn;
      if (parsed.requestSuccessful !== true || typeof value !== 'string' || typeof seconds !== 'number') return null;
      this.bearer = { value, expiresAt: this.now() + seconds * 1000 };
      return value;
    } catch {
      return null;
    }
  }

  /** One authorised call; on a 401 the bearer is renewed once and the call repeated. */
  private async call(path: string, init: RequestInit): Promise<Response | 'no-token' | 'network'> {
    for (const force of [false, true]) {
      const bearer = await this.token(force);
      if (!bearer) return 'no-token';
      let response: Response;
      try {
        response = await this.http(`${this.base}${path}`, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${bearer}` },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        return 'network';
      }
      if (response.status !== 401) return response;
    }
    return 'no-token';
  }

  /**
   * TRANSFER-1 (decision of 2026-12-09): ONE checkout offering card and bank
   * transfer together (MONNIFY_CHECKOUT_METHODS); the customer chooses. USSD
   * and phone number are never requested. Monnify must echo exactly that set
   * (any order), or the checkout is refused and nothing is opened.
   */
  async initialize(request: { reference: string; amountKobo: number; email: string; description?: string }): Promise<GatewayInitResult> {
    const refused = (message: string): GatewayInitResult => {
      this.logger.error(`Monnify refused to initialize ${request.reference}: ${message}`);
      return { outcome: 'refused', checkoutUrl: null, accessCode: null, gatewayReference: null, message };
    };
    const unknown = (message: string): GatewayInitResult => {
      this.logger.error(`Initialize outcome UNKNOWN for ${request.reference} (Monnify): ${message}. It will be verified.`);
      return { outcome: 'unknown', checkoutUrl: null, accessCode: null, gatewayReference: null, message };
    };
    if (request.amountKobo < MONNIFY_MIN_KOBO) return refused('amount below the N20 minimum');

    // The amount goes in as an exact naira literal: built as text from
    // integer kobo, never through a floating-point number.
    const rest = JSON.stringify({
      customerEmail: request.email,
      paymentReference: request.reference,
      // PASS-2: 'Parking pass' for a pass link's checkout; tickets unchanged.
      paymentDescription: request.description ?? 'Parking ticket',
      currencyCode: 'NGN',
      contractCode: this.contractCode ?? '',
      redirectUrl: this.redirectUrl ?? '',
      paymentMethods: [...MONNIFY_CHECKOUT_METHODS],
    });
    const requestText = `{"amount":${koboToNairaLiteral(request.amountKobo)},${rest.slice(1)}`;

    const response = await this.call('/api/v1/merchant/transactions/init-transaction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: requestText,
    });
    if (response === 'network') return unknown('request failed');
    if (response === 'no-token') return refused('could not sign in to Monnify');
    if (response.status >= 500) return unknown(`HTTP ${response.status}`);
    let parsed: { requestSuccessful?: boolean; responseBody?: Record<string, unknown> };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      return unknown('unreadable response');
    }
    if (parsed.requestSuccessful !== true) return refused(`HTTP ${response.status}`);
    // The docs: confirm the returned values match what was sent (the response
    // echoes no amount; that is proven at verify). A mismatch opens nothing.
    if (!initEchoMatches(request.reference, parsed.responseBody, MONNIFY_CHECKOUT_METHODS)) return refused('the answer did not match the request');
    const answer = parsed.responseBody as Record<string, unknown>;
    return {
      outcome: 'accepted',
      checkoutUrl: answer.checkoutUrl as string,
      accessCode: null,
      gatewayReference: typeof answer.transactionReference === 'string' ? answer.transactionReference : null,
      message: 'ok',
    };
  }

  async verify(reference: string): Promise<GatewayVerifyResult> {
    const response = await this.call(
      `/api/v2/merchant/transactions/query?paymentReference=${encodeURIComponent(reference)}`,
      { method: 'GET' },
    );
    if (response === 'network') return { kind: 'unknown', data: null, message: 'request failed' };
    if (response === 'no-token') return { kind: 'unknown', data: null, message: 'could not sign in' };
    if (response.status === 404) return { kind: 'not_found', data: null, message: 'not found' };
    if (response.status >= 500) return { kind: 'unknown', data: null, message: `HTTP ${response.status}` };
    let parsed: { requestSuccessful?: boolean; responseBody?: Record<string, unknown> };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      return { kind: 'unknown', data: null, message: 'unreadable response' };
    }
    const answer = parsed.responseBody;
    if (parsed.requestSuccessful !== true || !answer) return { kind: 'unknown', data: null, message: 'unexpected response shape' };
    // An answer only for the reference we asked about.
    if (answer.paymentReference !== reference) return { kind: 'unknown', data: null, message: 'reference mismatch' };
    if (monnifyAlarm(answer.paymentStatus)) {
      this.logger.error(
        `MONNIFY_${String(answer.paymentStatus).replace(/[^A-Z_]/g, '')} for ${reference}: never accepted as paid. ` +
          'Check it in the Monnify dashboard.',
      );
    }
    return { kind: monnifyKind(answer.paymentStatus), data: answer, message: String(answer.paymentStatus).replace(/[^A-Z_]/g, '') };
  }
}
