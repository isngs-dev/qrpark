import type { INestApplication } from '@nestjs/common';
import type { Payment } from '@prisma/client';
import {
  PaystackTerminalGateway,
  type TerminalCallResult,
  type TerminalLookup,
  type TerminalPresence,
  type VerifiablePayment,
} from '../paystack/terminal.gateway';
import { terminalKind, type TerminalMode } from '../paystack/terminal-verdicts';

/**
 * TERM-1: a fake card terminal business for every test. Installed over the
 * app's own gateway instance (as the fake Paystack is), so nothing can reach
 * the network. It keeps the requests it made, answers verify for them, and
 * records every call in order.
 */

export interface FakeRequest {
  id: number;
  request_code: string;
  offline_reference: string;
  amount: number;
  currency: string;
  domain: string;
  status: string;
  paid: boolean;
  pending_amount: number;
  /** Our own reference, which the real answer carries in metadata only. */
  ours: string;
}

export interface FakeTerminal {
  configured: boolean;
  mode: TerminalMode;
  /** Every call in order: "presence T1", "request QRP_..", "push T1 101", "delivered", "verify QRP_..", "lookup T1". */
  calls: string[];
  requests: FakeRequest[];
  presence: TerminalPresence;
  lookups: Map<string, TerminalLookup>;
  /** What the next request / push answers; the default is accepted. */
  onCreate: ((request: FakeRequest) => TerminalCallResult | Promise<TerminalCallResult>) | null;
  /** Runs INSIDE the push, before it answers. */
  onPush: ((terminalId: string, request: { requestId: string; offlineRef: string }) => TerminalCallResult | void | Promise<TerminalCallResult | void>) | null;
  /** Runs INSIDE a verify, before it answers. */
  onVerify: ((payment: VerifiablePayment) => void | Promise<void>) | null;
  /** Runs once, right after the next presence or verify answer was given: what happens BETWEEN two questions. */
  afterNextAnswer: (() => void) | null;
  delivered: boolean | null;
  /** When set, verify has no answer (a refused key, 404, no network...). */
  silent: boolean;
  request(payment: Pick<Payment, 'reference'>): FakeRequest;
  pay(payment: Pick<Payment, 'reference'>): void;
  reset(): void;
}

let nextId = 5_000_000 + Math.floor(Math.random() * 900_000_000);

export function installFakeTerminal(app: INestApplication): FakeTerminal {
  const gateway = app.get(PaystackTerminalGateway);
  const fake: FakeTerminal = {
    configured: true,
    mode: 'test',
    calls: [],
    requests: [],
    presence: 'free',
    lookups: new Map(),
    onCreate: null,
    onPush: null,
    onVerify: null,
    afterNextAnswer: null,
    delivered: true,
    silent: false,
    request(payment) {
      const found = fake.requests.find((r) => r.ours === payment.reference);
      if (!found) throw new Error('the fake terminal has no such request');
      return found;
    },
    pay(payment) {
      Object.assign(fake.request(payment), { paid: true, status: 'success', pending_amount: 0 });
    },
    reset() {
      Object.assign(fake, { configured: true, mode: 'test', presence: 'free', onCreate: null, onPush: null, onVerify: null, afterNextAnswer: null, delivered: true, silent: false });
      fake.calls.length = 0;
      fake.lookups.clear();
    },
  };
  const answered = <T>(value: T): T => {
    const then = fake.afterNextAnswer;
    fake.afterNextAnswer = null;
    then?.();
    return value;
  };
  gateway.isConfigured = () => fake.configured;
  gateway.mode = () => fake.mode;
  gateway.terminal = async (id) => {
    fake.calls.push(`lookup ${id}`);
    return fake.lookups.get(id) ?? { kind: 'not_found' };
  };
  gateway.presence = async (id) => {
    fake.calls.push(`presence ${id}`);
    return answered(fake.presence);
  };
  gateway.createRequest = async (r) => {
    fake.calls.push(`request ${r.reference}`);
    const id = nextId++;
    const made: FakeRequest = {
      id,
      request_code: `PRQ_${id.toString(36)}`,
      offline_reference: `46${id}`,
      amount: r.amountKobo,
      currency: 'NGN',
      domain: fake.mode,
      status: 'pending',
      paid: false,
      pending_amount: r.amountKobo,
      ours: r.reference,
    };
    if (fake.onCreate) return fake.onCreate(made);
    fake.requests.push(made);
    return { outcome: 'accepted', data: { ...made } };
  };
  gateway.push = async (terminalId, r) => {
    fake.calls.push(`push ${terminalId} ${r.requestId}`);
    const scripted = await fake.onPush?.(terminalId, r);
    return scripted ?? { outcome: 'accepted', data: { id: `ev${fake.calls.length}` } };
  };
  gateway.delivered = async () => {
    fake.calls.push('delivered');
    return fake.delivered;
  };
  gateway.verify = async (payment) => {
    fake.calls.push(`verify ${payment.reference}`);
    await fake.onVerify?.(payment);
    const found = fake.requests.find((r) => r.request_code === payment.gatewayReference);
    if (fake.silent || !found) return answered({ kind: 'unknown' as const, data: null, message: 'no answer' });
    const { ours: _ours, ...data } = found;
    return answered({ kind: terminalKind(payment, data), data, message: 'answered' });
  };
  return fake;
}
