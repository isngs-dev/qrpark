import { Injectable, Logger } from '@nestjs/common';
import type { Payment } from '@prisma/client';
import { terminalModeSetting } from '../gateways/terminal-config';
import type { GatewayVerifyResult } from '../gateways/payment-gateway';
import { terminalKind, type TerminalMode } from './terminal-verdicts';

/**
 * TERM-1: every call this app makes to Paystack about a card terminal, with
 * the terminal business's own restricted key. Written new, in the shape of
 * paystack.gateway.ts (abstract class, HTTP version; tests use a fake).
 *
 * Source (read 2026-12-23): https://paystack.com/docs/terminal/push-payment-requests/ ,
 * https://paystack.com/docs/api/terminal/ , https://paystack.com/docs/api/payment-request/
 *
 *   GET  /terminal/:id                    the admin saves a booth's terminal
 *   GET  /terminal/:id/presence           before every push and before a cancel
 *   POST /paymentrequest                  once per payment
 *   POST /terminal/:id/event              the push, and "Send again"
 *   GET  /terminal/:id/event/:event       did the terminal receive it
 *   GET  /paymentrequest/verify/:code     the only answer that can lead to PAID
 *
 * NEVER added here: archive (an archived request can no longer be verified, so
 * money paid on it would be invisible), notify, update, finalize, refunds,
 * commission, webhooks.
 *
 * NOTHING HERE IS LOGGED but the call's name, our reference and an HTTP
 * status: never the key, the offline reference, the customer or an answer.
 */

/** What verify needs: the payment's own request, amount and mode. */
export type VerifiablePayment = Pick<
  Payment,
  'reference' | 'provider' | 'amountKobo' | 'gatewayReference' | 'terminalRequestId' | 'terminalOfflineRef' | 'terminalMode'
>;

/** free: online and available. unknown: no answer we can trust. */
export type TerminalPresence = 'free' | 'busy' | 'offline' | 'unknown';

export type TerminalLookup =
  | { kind: 'found'; name: string | null; status: string | null; domain: string | null }
  | { kind: 'not_found' }
  | { kind: 'unknown' };

/** refused: a clear, well-formed "no". unknown: it MAY have been done. */
export interface TerminalCallResult {
  outcome: 'accepted' | 'refused' | 'unknown';
  /** createRequest: Paystack's answer, checked by terminalRequestOf. push: { id } of the event. */
  data: Record<string, unknown> | null;
}

export abstract class PaystackTerminalGateway {
  /** A key is set for the mode the server runs in. */
  abstract isConfigured(): boolean;
  abstract mode(): TerminalMode;
  abstract terminal(terminalId: string): Promise<TerminalLookup>;
  abstract presence(terminalId: string): Promise<TerminalPresence>;
  abstract createRequest(request: { reference: string; amountKobo: number; customerCode: string }): Promise<TerminalCallResult>;
  abstract push(terminalId: string, request: { requestId: string; offlineRef: string; reference: string }): Promise<TerminalCallResult>;
  /** null: no answer. */
  abstract delivered(terminalId: string, eventId: string): Promise<boolean | null>;
  abstract verify(payment: VerifiablePayment): Promise<GatewayVerifyResult>;
}

const PAYSTACK_API = 'https://api.paystack.co';
/** Short: a start makes up to four of these calls under the 90 s operator lock. */
const TIMEOUT_MS = 8_000;

interface Answer {
  /** 0: no answer at all. */
  http: number;
  ok: boolean | null;
  data: Record<string, unknown> | null;
}

@Injectable()
export class HttpPaystackTerminalGateway extends PaystackTerminalGateway {
  private readonly logger = new Logger(HttpPaystackTerminalGateway.name);

  private get key(): string | undefined {
    return process.env.PAYSTACK_TERMINAL_KEY?.trim() || undefined;
  }

  isConfigured(): boolean {
    return this.key !== undefined;
  }

  mode(): TerminalMode {
    return terminalModeSetting(process.env.PAYSTACK_TERMINAL_MODE);
  }

  /** One call. Never throws; `name` is what a log line may say. */
  private async call(name: string, method: 'GET' | 'POST', path: string, content?: Record<string, unknown>): Promise<Answer> {
    const none = (http: number): Answer => ({ http, ok: null, data: null });
    if (!this.key) return none(0);
    let response: Response;
    try {
      response = await fetch(`${PAYSTACK_API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.key}`, ...(content ? { 'Content-Type': 'application/json' } : {}) },
        body: content ? JSON.stringify(content) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.error(`Terminal ${name}: no answer (${(error as Error).name})`);
      return none(0);
    }
    if (response.status >= 400) this.logger.error(`Terminal ${name}: HTTP ${response.status}`);
    try {
      const answer = (await response.json()) as { status?: unknown; data?: unknown } | null;
      const data = answer?.data;
      return {
        http: response.status,
        ok: typeof answer?.status === 'boolean' ? answer.status : null,
        data: data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null,
      };
    } catch {
      return none(response.status);
    }
  }

  private good(a: Answer): a is Answer & { data: Record<string, unknown> } {
    return a.http >= 200 && a.http < 300 && a.ok === true && a.data !== null;
  }

  /** A clear "no" is a 4xx (not 408) with status false. Everything else may have been done. */
  private outcome(a: Answer): TerminalCallResult {
    if (this.good(a)) return { outcome: 'accepted', data: a.data };
    if (a.http >= 400 && a.http < 500 && a.http !== 408 && a.ok === false) return { outcome: 'refused', data: null };
    return { outcome: 'unknown', data: null };
  }

  async terminal(terminalId: string): Promise<TerminalLookup> {
    const a = await this.call('lookup', 'GET', `/terminal/${encodeURIComponent(terminalId)}`);
    if (a.http === 404) return { kind: 'not_found' };
    if (!this.good(a)) return { kind: 'unknown' };
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : null);
    return { kind: 'found', name: text(a.data.name), status: text(a.data.status), domain: text(a.data.domain) };
  }

  async presence(terminalId: string): Promise<TerminalPresence> {
    const a = await this.call('presence', 'GET', `/terminal/${encodeURIComponent(terminalId)}/presence`);
    if (!this.good(a)) return 'unknown';
    if (a.data.online === false) return 'offline';
    if (a.data.online !== true) return 'unknown';
    return a.data.available === true ? 'free' : a.data.available === false ? 'busy' : 'unknown';
  }

  async createRequest(request: { reference: string; amountKobo: number; customerCode: string }): Promise<TerminalCallResult> {
    return this.outcome(
      await this.call('request', 'POST', '/paymentrequest', {
        customer: request.customerCode,
        // Paystack takes minor units, which is what we store.
        amount: request.amountKobo,
        currency: 'NGN',
        description: 'Parking ticket',
        // The default (true) emails the offline reference, which can be typed into a terminal to pay.
        send_notification: false,
        // A cross-check in their dashboard only; nothing here depends on it.
        metadata: { reference: request.reference },
      }),
    );
  }

  async push(terminalId: string, request: { requestId: string; offlineRef: string; reference: string }): Promise<TerminalCallResult> {
    const id = Number(request.requestId);
    return this.outcome(
      await this.call(`push of ${request.reference}`, 'POST', `/terminal/${encodeURIComponent(terminalId)}/event`, {
        type: 'invoice',
        action: 'process',
        data: { id: Number.isSafeInteger(id) ? id : request.requestId, reference: request.offlineRef },
      }),
    );
  }

  async delivered(terminalId: string, eventId: string): Promise<boolean | null> {
    const a = await this.call('delivery', 'GET', `/terminal/${encodeURIComponent(terminalId)}/event/${encodeURIComponent(eventId)}`);
    return this.good(a) && typeof a.data.delivered === 'boolean' ? a.data.delivered : null;
  }

  /** A refused key, 404, 429, 5xx, no answer or an answer we do not understand: unknown. Never "not paid". */
  async verify(payment: VerifiablePayment): Promise<GatewayVerifyResult> {
    if (!payment.gatewayReference || payment.terminalMode !== this.mode()) return { kind: 'unknown', data: null, message: 'not asked' };
    const a = await this.call(`verify of ${payment.reference}`, 'GET', `/paymentrequest/verify/${encodeURIComponent(payment.gatewayReference)}`);
    if (!this.good(a)) return { kind: 'unknown', data: null, message: `HTTP ${a.http}` };
    return { kind: terminalKind(payment, a.data), data: a.data, message: 'answered' };
  }
}
