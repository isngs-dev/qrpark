import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, type TestApp } from '../test-support/app';
import { addBoothOperator, agePayment, clearPending, newKey, startCard } from '../test-support/payments';
import { as, makeTicket } from '../test-support/tickets';
import { LockService } from '../lock/lock.service';
import { SettlementService } from './settlement.service';

/**
 * TERM-1 step 2: "Card on terminal" through the real app over HTTP, with the
 * fake terminal business. Start, the wait, Send again, cancel.
 */

let t: TestApp;
let settlement: SettlementService;
const TERMINAL = `T${randomBytes(6).toString('hex')}`;

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  settlement = t.app.get(SettlementService);
});
after(() => t?.close());
beforeEach(async () => {
  t.terminal.reset();
  t.logs.length = 0;
  await t.prisma.payment.updateMany({ where: { siteId: t.siteId, status: 'PENDING' }, data: { status: 'ABANDONED' } });
  await t.prisma.gate.update({ where: { id: t.boothGateId }, data: { cardTerminalId: TERMINAL, cardTerminalName: 'Booth terminal' } });
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalCustomerCode: 'CUS_test1', terminalPaymentsEnabled: true, paymentWindowMinutes: 5 } });
});

const booth = () => t.users.booth.id;
const start = (ticketId: string, o: { key?: string; user?: string; extra?: object } = {}) =>
  as(t, o.user ?? booth(), 'POST', '/payments/terminal', { ticketId, idempotencyKey: o.key ?? newKey(), ...o.extra });
const row = (id: string) => t.prisma.payment.findUniqueOrThrow({ where: { id } });
const ticketRow = (id: string) => t.prisma.ticket.findUniqueOrThrow({ where: { id } });
const rowsOf = (ticketId: string) => t.prisma.payment.findMany({ where: { ticketId } });
const cancel = (id: string, force?: boolean) => as(t, booth(), 'POST', `/payments/${id}/cancel`, force === undefined ? {} : { force });
const resend = (id: string, user = booth()) => as(t, user, 'POST', `/payments/${id}/terminal/resend`, {});
const pushes = () => t.terminal.calls.filter((c) => c.startsWith('push '));
const ageSeconds = (id: string, s: number) =>
  t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = created_at - make_interval(secs => $1), terminal_pushed_at = terminal_pushed_at - make_interval(secs => $1) WHERE id = $2::uuid`, s, id);
const audits = (action: string, targetId: string) => t.prisma.auditLog.findMany({ where: { action: action as never, targetId } });

async function started() {
  const ticket = await makeTicket(t);
  const res = await start(ticket.id);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { ticket, payment: await row(res.body.id), body: res.body };
}

// ------------------------------------------------------------------- start

test('E1 start: PENDING, the ticket fee, this booth\'s terminal and mode; the ticket stays UNPAID', async () => {
  const { ticket, payment, body } = await started();
  assert.deepEqual(
    [payment.status, payment.method, payment.provider, payment.amountKobo, payment.terminalId, payment.terminalMode],
    ['PENDING', 'TERMINAL', 'PAYSTACK_TERMINAL', ticket.feeKobo, TERMINAL, 'test'],
  );
  const request = t.terminal.request(payment);
  assert.deepEqual([request.amount, request.request_code, String(request.id), request.offline_reference], [ticket.feeKobo, payment.gatewayReference, payment.terminalRequestId, payment.terminalOfflineRef]);
  assert.ok(payment.terminalPushedAt && payment.terminalEventId);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
  assert.deepEqual([body.terminal.mode, body.terminal.terminalName, body.terminal.delivered], ['test', 'Booth terminal', false]);
  assert.ok(body.terminal.cancelInSeconds > 50 && body.terminal.cancelInSeconds <= 60);
  assert.deepEqual(t.terminal.calls.map((c) => c.split(' ')[0]), ['presence', 'request', 'push']);
  // Paystack's request code and the ticket's token never leave the backend; the offline reference: O3.
  for (const secret of [payment.gatewayReference!, ticket.token]) assert.ok(!JSON.stringify(body).includes(secret));
});

test('E2 the fee is the ticket\'s snapshot after a price change; an amount or terminal sent by the app is refused', async () => {
  const ticket = await makeTicket(t);
  const category = await t.prisma.vehicleCategory.findFirstOrThrow({ where: { siteId: t.siteId } });
  await t.prisma.vehicleCategory.update({ where: { id: category.id }, data: { priceKobo: category.priceKobo * 3 } });
  try {
    for (const extra of [{ amountKobo: 100 }, { terminalId: 'T1' }, { mode: 'live' }]) assert.equal((await start(ticket.id, { extra })).status, 400);
    assert.equal((await rowsOf(ticket.id)).length, 0);
    const res = await start(ticket.id);
    assert.equal(res.body.amountKobo, ticket.feeKobo);
    assert.equal(t.terminal.request(res.body).amount, ticket.feeKobo);
  } finally {
    await t.prisma.vehicleCategory.update({ where: { id: category.id }, data: { priceKobo: category.priceKobo } });
  }
});

test('E3 the request is COMMITTED before it is pushed: another connection sees it from inside the push', async () => {
  const ticket = await makeTicket(t);
  let inside: Awaited<ReturnType<typeof row>> | null = null;
  t.terminal.onPush = async () => {
    inside = (await rowsOf(ticket.id))[0];
  };
  assert.equal((await start(ticket.id)).status, 201);
  assert.ok(inside, 'no payment row while pushing');
  const saw = inside as Awaited<ReturnType<typeof row>>;
  assert.ok(saw.gatewayReference && saw.terminalRequestId && saw.terminalOfflineRef && saw.terminalPushedAt, 'the request was not saved before the push');
});

test('E4 not offered: switch off, no terminal at the booth, or no key: 409 and nothing at all happens', async () => {
  const ticket = await makeTicket(t);
  const refused = async (why: string) => {
    const res = await start(ticket.id);
    assert.equal(res.status, 409, `${why}: ${JSON.stringify(res.body)}`);
    assert.equal((await rowsOf(ticket.id)).length, 0);
    assert.equal(t.terminal.calls.length, 0);
    const options = await as(t, booth(), 'GET', '/payments/options');
    assert.equal(options.body.terminal.offered, false, why);
  };
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalPaymentsEnabled: false } });
  await refused('switch off');
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalPaymentsEnabled: true } });
  t.terminal.configured = false;
  await refused('no key');
  t.terminal.configured = true;
  await t.prisma.gate.update({ where: { id: t.boothGateId }, data: { cardTerminalId: null, cardTerminalName: null } });
  await refused('no terminal');
});

test('E5 the terminal is offline, busy, or its state is unknown: a plain message, no row, no request', async () => {
  const ticket = await makeTicket(t);
  for (const [presence, status, text] of [['offline', 409, /offline/], ['busy', 409, /busy/], ['unknown', 503, /did not answer/]] as const) {
    t.terminal.presence = presence;
    const res = await start(ticket.id);
    assert.equal(res.status, status);
    assert.match(res.body.message, text);
  }
  assert.equal((await rowsOf(ticket.id)).length, 0);
  assert.ok(!t.terminal.calls.some((c) => !c.startsWith('presence')));
});

test('E6 every failure of the request: ABANDONED, never pushed, the ticket free for cash at once', async () => {
  type Create = NonNullable<TestApp['terminal']['onCreate']>;
  const cases: Array<[string, number, Create]> = [
    ['refused', 502, () => ({ outcome: 'refused', data: null })],
    ['no answer', 503, () => ({ outcome: 'unknown', data: null })],
    ['another amount', 502, (r) => ({ outcome: 'accepted', data: { ...r, amount: r.amount + 1 } })],
    ['another currency', 502, (r) => ({ outcome: 'accepted', data: { ...r, currency: 'USD' } })],
    ['the other mode', 502, (r) => ({ outcome: 'accepted', data: { ...r, domain: 'live' } })],
    ['no offline reference', 502, (r) => ({ outcome: 'accepted', data: { ...r, offline_reference: undefined } })],
  ];
  for (const [name, status, onCreate] of cases) {
    const ticket = await makeTicket(t);
    t.terminal.onCreate = onCreate;
    const res = await start(ticket.id);
    assert.equal(res.status, status, name);
    assert.match(res.body.message, /[Nn]othing was sent/, name);
    const [payment] = await rowsOf(ticket.id);
    assert.deepEqual([payment.status, payment.terminalPushedAt], ['ABANDONED', null], name);
    assert.equal((await as(t, booth(), 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() })).status, 201, name);
  }
  assert.equal(pushes().length, 0);
});

test('E7 the push: a clear refusal ends it (502); no answer leaves it PENDING, blocking a second payment', async () => {
  const one = await makeTicket(t);
  t.terminal.onPush = () => ({ outcome: 'refused', data: null });
  const refused = await start(one.id);
  assert.equal(refused.status, 502);
  assert.equal((await row(refused.body.paymentId)).status, 'ABANDONED');

  const two = await makeTicket(t);
  t.terminal.onPush = () => ({ outcome: 'unknown', data: null });
  const unknown = await start(two.id);
  assert.deepEqual([unknown.status, unknown.body.status, unknown.body.terminal.delivered], [201, 'PENDING', false]);
  const cash = await as(t, booth(), 'POST', '/payments/cash', { ticketId: two.id, idempotencyKey: newKey() });
  assert.deepEqual([cash.status, cash.body.pendingPaymentId], [409, unknown.body.id]);
  // It did arrive, and the customer paid.
  t.terminal.pay(unknown.body);
  await settlement.verifyAndApply(unknown.body.reference);
  assert.equal((await ticketRow(two.id)).paymentStatus, 'PAID');
});

test('E8 a double tap: one payment, one request, one push; the key is not a Pay online or cash key', async () => {
  const ticket = await makeTicket(t);
  const key = newKey();
  const [a, b] = await Promise.all([start(ticket.id, { key }), start(ticket.id, { key })]);
  const again = await start(ticket.id, { key });
  assert.equal(again.status, 200);
  for (const r of [a, b]) if (r.status < 300) assert.equal(r.body.id, again.body.id);
  assert.equal((await rowsOf(ticket.id)).length, 1);
  assert.equal(pushes().length, 1);
  await clearPending(t, booth());
  for (const path of ['/payments/card', '/payments/cash']) {
    assert.equal((await as(t, booth(), 'POST', path, { ticketId: ticket.id, idempotencyKey: key })).status, 409, path);
  }
});

test('E9 two operators, one ticket; and two tickets, one terminal: exactly one push', async () => {
  const other = await addBoothOperator(t, `term.${Date.now()}`);
  const ticket = await makeTicket(t);
  let res = await Promise.all([start(ticket.id), start(ticket.id, { user: other.id })]);
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409]);
  assert.equal(pushes().length, 1);
  await t.prisma.payment.updateMany({ where: { siteId: t.siteId, status: 'PENDING' }, data: { status: 'ABANDONED' } });
  t.terminal.calls.length = 0;
  const [x, y] = [await makeTicket(t), await makeTicket(t)];
  res = await Promise.all([start(x.id), start(y.id, { user: other.id })]);
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409], JSON.stringify(res.map((r) => r.body)));
  assert.equal(pushes().length, 1);
});

test('E10 paid, used and earlier-day tickets are refused with nothing sent', async () => {
  const paid = await makeTicket(t, { paid: 'CASH' });
  const old = await makeTicket(t, { issuedAt: '2026-11-01T10:00:00Z' });
  assert.match((await start(paid.id)).body.message, /already paid/);
  assert.match((await start(old.id)).body.message, /expired/);
  assert.ok(!t.terminal.calls.some((c) => /^(request|push)/.test(c)));
});

test('E11 a new try, by terminal or Pay online, first re-asks the ticket\'s earlier terminal request: paid there means PAID, nothing new', async () => {
  for (const again of [(id: string) => start(id), (id: string) => startCard(t, booth(), { ticketId: id })]) {
    const { ticket, payment } = await started();
    await t.prisma.payment.update({ where: { id: payment.id }, data: { status: 'ABANDONED' } });
    t.terminal.pay(payment);
    const inits = t.paystack.initCalls.length;
    const res = await again(ticket.id);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.message, /already paid/);
    assert.equal((await row(payment.id)).status, 'SUCCESS');
    assert.equal((await rowsOf(ticket.id)).length, 1);
    assert.equal(t.paystack.initCalls.length, inits);
  }
});

test('E12 the exit refuses the ticket until Paystack\'s verify answer; then lets it out once', async () => {
  const { ticket, payment } = await started();
  const exit = () => as(t, t.users.exit.id, 'POST', '/tickets/validate', { token: ticket.token });
  t.terminal.pay(payment);
  assert.equal((await exit()).body.result, 'PAYMENT_REQUIRED');
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await exit()).body.result, 'VALID');
  assert.equal((await exit()).body.result, 'ALREADY_USED');
  const view = await as(t, booth(), 'GET', `/payments/${payment.id}`);
  assert.deepEqual([view.body.status, view.body.ticket.paymentMethod], ['SUCCESS', 'TERMINAL']);
});

// ------------------------------------------------------------------ live mode

test('E13 while the terminal is live, a Pay online in test mode is refused; a test payment is never asked with the live key', async () => {
  const { payment, ticket } = await started();
  process.env.PAYSTACK_TERMINAL_MODE = 'live';
  t.terminal.mode = 'live';
  try {
    t.terminal.pay(payment);
    t.terminal.calls.length = 0;
    await settlement.verifyAndApply(payment.reference);
    assert.deepEqual(t.terminal.calls, []);
    assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
    const inits = t.paystack.initCalls.length;
    const fresh = await makeTicket(t);
    const res = await startCard(t, booth(), { ticketId: fresh.id });
    assert.deepEqual([res.status, t.paystack.initCalls.length], [409, inits]);
    assert.match(res.body.message, /test mode/);
    assert.equal((await rowsOf(fresh.id)).length, 0);
    const options = await as(t, booth(), 'GET', '/payments/options');
    assert.deepEqual([options.body.online.offered, options.body.terminal.offered, options.body.terminal.mode], [false, true, 'live']);
  } finally {
    delete process.env.PAYSTACK_TERMINAL_MODE;
  }
});

// -------------------------------------------------------------------- options

test('E14 options after a restart: this operator\'s open payment, then the one just ended; nobody else\'s', async () => {
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET updated_at = now() - interval '1 hour' WHERE site_id = $1::uuid`, t.siteId);
  const { payment } = await started();
  const mine = async (user = booth()) => (await as(t, user, 'GET', '/payments/options')).body;
  let o = await mine();
  assert.deepEqual([o.online.offered, o.terminal.offered, o.terminal.terminalName, o.current.id, o.current.status], [true, true, 'Booth terminal', payment.id, 'PENDING']);
  const other = await addBoothOperator(t, `opt.${Date.now()}`);
  assert.equal((await mine(other.id)).current, null);
  t.terminal.pay(payment);
  await settlement.verifyAndApply(payment.reference);
  o = await mine();
  assert.deepEqual([o.current.id, o.current.status, o.current.ticket.paymentStatus], [payment.id, 'SUCCESS', 'PAID']);
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET updated_at = now() - interval '11 minutes' WHERE id = $1::uuid`, payment.id);
  assert.equal((await mine()).current, null);
});

// ----------------------------------------------------------------- send again

test('E15 Send again: the SAME request, never a new one; once per 10 seconds; audited', async () => {
  const { payment, ticket } = await started();
  const early = await resend(payment.id);
  assert.equal(early.status, 409);
  await ageSeconds(payment.id, 11);
  t.terminal.calls.length = 0;
  const twice = await Promise.all([resend(payment.id), resend(payment.id)]);
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409], JSON.stringify(twice.map((r) => r.body)));
  assert.deepEqual(pushes(), [`push ${TERMINAL} ${payment.terminalRequestId}`]);
  assert.ok(!t.terminal.calls.some((c) => c.startsWith('request ')));
  const now = await row(payment.id);
  assert.deepEqual([now.gatewayReference, now.terminalOfflineRef, now.status], [payment.gatewayReference, payment.terminalOfflineRef, 'PENDING']);
  const log = await audits('PAYMENT_TERMINAL_RESENT', payment.id);
  assert.deepEqual(log.map((l) => [l.actorId, l.detail]), [[booth(), { ticketNumber: ticket.ticketNumber, reference: payment.reference, terminalId: TERMINAL }]]);
});

test('E16 Send again asks first: paid settles it and sends nothing; no answer, busy or offline sends nothing', async () => {
  const { payment, ticket } = await started();
  await ageSeconds(payment.id, 11);
  t.terminal.calls.length = 0;
  t.terminal.silent = true;
  assert.equal((await resend(payment.id)).status, 503);
  t.terminal.silent = false;
  for (const p of ['busy', 'offline'] as const) {
    t.terminal.presence = p;
    assert.equal((await resend(payment.id)).status, 409, p);
  }
  t.terminal.presence = 'unknown';
  assert.equal((await resend(payment.id)).status, 503);
  t.terminal.presence = 'free';
  t.terminal.pay(payment);
  const res = await resend(payment.id);
  assert.deepEqual([res.status, res.body.status], [200, 'SUCCESS']);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'PAID');
  assert.equal(pushes().length, 0);
  assert.equal((await audits('PAYMENT_TERMINAL_RESENT', payment.id)).length, 0);
  assert.equal((await resend(payment.id)).status, 409, 'an ended payment');
});

test('E17 Send again: a refused push leaves it PENDING; another operator, a Pay online payment or a bad id is 404; past the window 409', async () => {
  const { payment } = await started();
  await ageSeconds(payment.id, 11);
  t.terminal.onPush = () => ({ outcome: 'refused', data: null });
  assert.equal((await resend(payment.id)).status, 502);
  assert.equal((await row(payment.id)).status, 'PENDING');
  const other = await addBoothOperator(t, `rs.${Date.now()}`);
  assert.equal((await resend(payment.id, other.id)).status, 404);
  assert.equal((await resend('nonsense')).status, 404);
  await agePayment(t, payment.id, 6);
  await ageSeconds(payment.id, 11);
  t.terminal.calls.length = 0;
  assert.equal((await resend(payment.id)).status, 409);
  assert.equal(pushes().length, 0);
  await clearPending(t, booth());
  const card = await startCard(t, booth(), { ticketId: (await makeTicket(t)).id });
  assert.equal((await resend(card.body.id)).status, 404);
});

// -------------------------------------------------------------------- cancel

test('E18 cancel: not before 60 s; unpaid and the terminal free: ABANDONED, audited, cash at once', async () => {
  const { payment, ticket } = await started();
  assert.equal((await cancel(payment.id)).status, 409);
  await ageSeconds(payment.id, 61);
  const res = await cancel(payment.id);
  assert.deepEqual([res.status, res.body.outcome, res.body.forced], [200, 'CANCELLED', false]);
  assert.deepEqual((await audits('PAYMENT_CANCELLED', payment.id)).map((l) => l.detail), [{ ticketNumber: ticket.ticketNumber, forced: false }]);
  assert.equal((await as(t, booth(), 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() })).status, 201);
});

test('E19 cancel while the terminal is busy: "Cancel it on the terminal first", nothing changes, not even with force', async () => {
  const { payment } = await started();
  await ageSeconds(payment.id, 61);
  t.terminal.presence = 'busy';
  for (const silent of [false, true]) {
    t.terminal.silent = silent;
    for (const force of [undefined, true]) {
      const res = await cancel(payment.id, force);
      assert.deepEqual([res.status, res.body.canForce ?? false], [409, false], `silent ${silent} force ${force}`);
      assert.match(res.body.message, /on the terminal first/);
      assert.equal((await row(payment.id)).status, 'PENDING');
    }
  }
  assert.equal((await audits('PAYMENT_CANCELLED', payment.id)).length, 0);
});

test('E20 cancel with no answer: nothing changes; "cancel anyway" ends it, audited as forced, and it is still re-checked', async () => {
  const cases: Array<() => void> = [() => (t.terminal.silent = true), () => (t.terminal.presence = 'offline'), () => (t.terminal.presence = 'unknown')];
  for (const make of cases) {
    t.terminal.reset();
    const { payment, ticket } = await started();
    await ageSeconds(payment.id, 61);
    make();
    const asked = await cancel(payment.id);
    assert.deepEqual([asked.status, asked.body.canForce], [503, true], JSON.stringify(asked.body));
    assert.equal((await row(payment.id)).status, 'PENDING');
    const forced = await cancel(payment.id, true);
    assert.deepEqual([forced.status, forced.body.outcome, forced.body.forced], [200, 'CANCELLED', true]);
    const log = await audits('PAYMENT_CANCELLED', payment.id);
    assert.deepEqual(log.map((l) => [l.actorId, l.detail]), [[booth(), { ticketNumber: ticket.ticketNumber, forced: true }]]);
    // The customer had paid after all.
    t.terminal.reset();
    t.terminal.pay(payment);
    await settlement.verifyEnded(payment.reference);
    assert.deepEqual([(await row(payment.id)).status, (await ticketRow(ticket.id)).paymentStatus], ['SUCCESS', 'PAID']);
  }
});

test('E21 cancel when it was paid: PAID, never cancelled, with or without force, whatever the terminal is doing', async () => {
  for (const force of [undefined, true]) {
    t.terminal.reset();
    const { payment, ticket } = await started();
    await ageSeconds(payment.id, 61);
    t.terminal.pay(payment);
    t.terminal.presence = 'busy';
    const res = await cancel(payment.id, force);
    assert.deepEqual([res.status, res.body.outcome], [200, 'ALREADY_PAID']);
    assert.equal((await ticketRow(ticket.id)).paymentStatus, 'PAID');
  }
});

test('E22 a payment settled while the cancel was asking wins: not cancelled', async () => {
  const { payment, ticket } = await started();
  await ageSeconds(payment.id, 61);
  t.terminal.onVerify = async () => {
    // Answered "pending" to the cancel, then paid and settled by a check before the cancel writes.
    t.terminal.onVerify = null;
    const before = { ...t.terminal.request(payment) };
    t.terminal.pay(payment);
    await settlement.verifyAndApply(payment.reference);
    Object.assign(t.terminal.request(payment), before);
  };
  const res = await cancel(payment.id);
  assert.equal(res.body.outcome, 'ALREADY_PAID', JSON.stringify(res.body));
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'PAID');
  assert.equal((await audits('PAYMENT_CANCELLED', payment.id)).length, 0);
});

test('E26 the customer finishes paying between the two questions of a cancel or a Send again: PAID, never cancelled, never sent again', async () => {
  for (const ask of [cancel, resend]) {
    t.terminal.reset();
    const { payment, ticket } = await started();
    await ageSeconds(payment.id, 61);
    t.terminal.calls.length = 0;
    t.terminal.presence = 'busy';
    t.terminal.afterNextAnswer = () => {
      t.terminal.pay(payment);
      t.terminal.presence = 'free';
    };
    const res = await ask(payment.id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([(await row(payment.id)).status, (await ticketRow(ticket.id)).paymentStatus], ['SUCCESS', 'PAID']);
    assert.equal(pushes().length, 0);
  }
});

test('E23 a payment never sent to the terminal (the server stopped): cancelled without asking anyone', async () => {
  const ticket = await makeTicket(t);
  const hex = randomBytes(8).toString('hex');
  const payment = await t.prisma.payment.create({
    data: {
      siteId: t.siteId, ticketId: ticket.id, amountKobo: ticket.feeKobo, method: 'TERMINAL', provider: 'PAYSTACK_TERMINAL', reference: `QRP_${hex}`,
      idempotencyKey: hex + hex, operatorId: booth(), gateId: t.boothGateId, deviceRef: 'test-booth-device', terminalId: TERMINAL, terminalMode: 'test',
    },
  });
  await ageSeconds(payment.id, 61);
  const res = await cancel(payment.id);
  assert.deepEqual([res.body.outcome, res.body.forced], ['CANCELLED', false]);
  assert.deepEqual(t.terminal.calls, []);
});

test('E24 cash taken after a cancel, then the money arrives on the terminal: DUPLICATE, logged', async () => {
  const { payment, ticket } = await started();
  await ageSeconds(payment.id, 61);
  await cancel(payment.id);
  await as(t, booth(), 'POST', '/payments/cash', { ticketId: ticket.id, idempotencyKey: newKey() });
  t.terminal.pay(payment);
  await settlement.verifyEnded(payment.reference);
  assert.equal((await row(payment.id)).status, 'DUPLICATE');
  assert.ok(t.logs.some((l) => l.includes('DOUBLE_PAYMENT') && l.includes(payment.reference)));
});

test('E25 no offline reference, request code or ticket token in any log line of a whole payment', async () => {
  const { payment, ticket } = await started();
  await ageSeconds(payment.id, 11);
  await resend(payment.id);
  t.terminal.pay(payment);
  await settlement.verifyAndApply(payment.reference);
  assert.ok(t.logs.length > 0);
  for (const secret of [payment.terminalOfflineRef!, payment.gatewayReference!, ticket.token, 'CUS_test1']) {
    assert.ok(!t.logs.some((l) => l.includes(secret)), secret);
  }
});

// ---------------------------------------------- TERM-2: opened by the booth app

/** The booth app opens Paystack's app itself: the server makes the request and pushes nothing. */
async function opened(ticket?: Awaited<ReturnType<typeof makeTicket>>) {
  const of = ticket ?? (await makeTicket(t));
  const res = await start(of.id, { extra: { via: 'app' } });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { ticket: of, payment: await row(res.body.id), body: res.body };
}
const see = async (id: string, user = booth()) => as(t, user, 'GET', `/payments/${id}`);

test('O1 via "app": the same checks, row and saved request, but NO push; the answer has the server\'s amount and the reference', async () => {
  const { ticket, payment, body } = await opened();
  assert.deepEqual(t.terminal.calls.map((c) => c.split(' ')[0]), ['presence', 'request']);
  assert.deepEqual(
    [payment.status, payment.provider, payment.amountKobo, payment.terminalId, payment.terminalMode, payment.terminalEventId, payment.terminalDeliveredAt],
    ['PENDING', 'PAYSTACK_TERMINAL', ticket.feeKobo, TERMINAL, 'test', null, null],
  );
  const request = t.terminal.request(payment);
  assert.deepEqual([body.amountKobo, body.terminal.offlineReference], [request.amount, request.offline_reference]);
  assert.equal(body.amountKobo, ticket.feeKobo);
  assert.ok(payment.terminalPushedAt && body.terminal.sentAt, 'given out: recorded before the answer');
  assert.equal(body.terminal.delivered, false);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
  // The fake's offline reference contains its request id, so it is taken out before looking.
  const rest = JSON.stringify(body).replace(payment.terminalOfflineRef!, '');
  for (const secret of [payment.gatewayReference!, payment.terminalRequestId!, ticket.token]) assert.ok(!rest.includes(secret));
});

test('O2 without via: pushed as before, so an older app keeps working; options says that opening is supported', async () => {
  const { payment } = await started();
  assert.deepEqual(pushes(), [`push ${TERMINAL} ${payment.terminalRequestId}`]);
  assert.equal((await as(t, booth(), 'GET', '/payments/options')).body.terminal.canOpen, true);
});

test('O3 the reference: only to the payment\'s own operator, only while PENDING and inside the payment window', async () => {
  const { payment } = await opened();
  const ref = payment.terminalOfflineRef!;
  assert.equal((await see(payment.id)).body.terminal.offlineReference, ref);
  assert.equal((await as(t, booth(), 'GET', '/payments/options')).body.current.terminal.offlineReference, ref, 'found again after a restart');
  const other = await addBoothOperator(t, `op.${Date.now()}`);
  const theirs = [await see(payment.id, other.id), await as(t, other.id, 'GET', '/payments/options'), await see(payment.id, t.users.admin.id)];
  const taken = await start(payment.ticketId!, { user: other.id, extra: { via: 'app' } });
  assert.equal(taken.status, 409);
  for (const res of [...theirs, taken]) assert.ok(!JSON.stringify(res.body).includes(ref));
  await agePayment(t, payment.id, 6);
  const late = await see(payment.id);
  assert.deepEqual([late.body.status, late.body.terminal.offlineReference], ['PENDING', null], 'past the window: not opened again');
  await settlement.verifyAndApply(payment.reference);
  const over = await see(payment.id);
  assert.deepEqual([over.body.status, over.body.terminal.offlineReference], ['ABANDONED', null]);
  const paid = await opened();
  t.terminal.pay(paid.payment);
  await settlement.verifyAndApply(paid.payment.reference);
  const done = await see(paid.payment.id);
  assert.deepEqual([done.body.status, done.body.terminal.offlineReference], ['SUCCESS', null]);
});

test('O4 a request that is not saved as given out is never shown, and a failed one gives no reference', async () => {
  const ticket = await makeTicket(t);
  let during: Awaited<ReturnType<typeof see>> | null = null;
  t.terminal.onCreate = async (r) => {
    during = await see((await rowsOf(ticket.id))[0].id);
    return { outcome: 'accepted', data: { ...r, amount: r.amount + 1 } };
  };
  const res = await start(ticket.id, { extra: { via: 'app' } });
  assert.equal(res.status, 502);
  assert.equal(during!.body.terminal.offlineReference, null);
  const [payment] = await rowsOf(ticket.id);
  assert.deepEqual([payment.status, payment.terminalPushedAt, payment.terminalOfflineRef], ['ABANDONED', null, null]);
  assert.equal(pushes().length, 0);
});

test('O5 via is "app" or nothing, only on this route; an amount is still refused; the switch still rules', async () => {
  const ticket = await makeTicket(t);
  for (const extra of [{ via: 'push' }, { via: null }, { via: true }, { via: ['app'] }, { via: 'app', amountKobo: ticket.feeKobo }, { via: 'app', offlineReference: '46' }]) {
    assert.equal((await start(ticket.id, { extra })).status, 400, JSON.stringify(extra));
  }
  for (const route of ['cash', 'card']) {
    assert.equal((await as(t, booth(), 'POST', `/payments/${route}`, { ticketId: ticket.id, idempotencyKey: newKey(), via: 'app' })).status, 400, route);
  }
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalPaymentsEnabled: false } });
  assert.equal((await start(ticket.id, { extra: { via: 'app' } })).status, 409);
  assert.equal((await rowsOf(ticket.id)).length, 0);
  assert.equal(t.terminal.calls.length, 0);
});

test('O6 a double tap and a repeat after a lost answer: one payment, one request, the same reference, no push', async () => {
  const ticket = await makeTicket(t);
  const key = newKey();
  const both = await Promise.all([start(ticket.id, { key, extra: { via: 'app' } }), start(ticket.id, { key, extra: { via: 'app' } })]);
  const again = await start(ticket.id, { key, extra: { via: 'app' } });
  assert.equal(again.status, 200);
  const [payment, ...more] = await rowsOf(ticket.id);
  assert.equal(more.length, 0);
  assert.ok(both.some((r) => r.status === 201));
  assert.deepEqual([again.body.id, again.body.terminal.offlineReference], [payment.id, payment.terminalOfflineRef]);
  assert.equal(t.terminal.calls.filter((c) => c.startsWith('request ')).length, 1);
  assert.equal(pushes().length, 0);
});

test('O7 PAID only from the verify answer: what the app saw changes nothing; then the exact amount pays it', async () => {
  const { payment, ticket } = await opened();
  await settlement.verifyAndApply(payment.reference);
  assert.deepEqual([(await see(payment.id)).body.status, (await ticketRow(ticket.id)).paymentStatus], ['PENDING', 'UNPAID']);
  Object.assign(t.terminal.request(payment), { paid: true, status: 'success', pending_amount: 0, amount: payment.amountKobo - 100 });
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID', 'another amount');
  await clearPending(t, booth());
  const good = await opened();
  t.terminal.pay(good.payment);
  await settlement.verifyAndApply(good.payment.reference);
  assert.deepEqual([(await row(good.payment.id)).status, (await ticketRow(good.ticket.id)).paymentStatus], ['SUCCESS', 'PAID']);
});

test('O8 "Send to terminal" is the fallback: the SAME request pushed, after 10 seconds, asked first; one payment', async () => {
  const { payment, ticket } = await opened();
  assert.equal((await resend(payment.id)).status, 409, 'too soon');
  await ageSeconds(payment.id, 11);
  assert.equal((await resend(payment.id)).status, 200);
  assert.deepEqual(pushes(), [`push ${TERMINAL} ${payment.terminalRequestId}`]);
  assert.equal(t.terminal.calls.filter((c) => c.startsWith('request ')).length, 1);
  assert.ok((await row(payment.id)).terminalEventId);
  await ageSeconds(payment.id, 11);
  t.terminal.pay(payment);
  const paid = await resend(payment.id);
  assert.deepEqual([paid.body.status, pushes().length, (await rowsOf(ticket.id)).length], ['SUCCESS', 1, 1]);
});

test('O9 cancel of an opened payment asks the terminal and Paystack, though nothing was pushed: busy stops it, paid is PAID', async () => {
  const { payment } = await opened();
  await ageSeconds(payment.id, 61);
  t.terminal.presence = 'busy';
  assert.equal((await cancel(payment.id, true)).status, 409);
  t.terminal.presence = 'free';
  t.terminal.calls.length = 0;
  const res = await cancel(payment.id);
  assert.deepEqual([res.body.outcome, t.terminal.calls.map((c) => c.split(' ')[0])], ['CANCELLED', ['presence', 'verify']]);
  assert.equal(res.body.payment.terminal.offlineReference, null);
  const paid = await opened();
  await ageSeconds(paid.payment.id, 61);
  t.terminal.pay(paid.payment);
  assert.equal((await cancel(paid.payment.id, true)).body.outcome, 'ALREADY_PAID');
  assert.equal((await ticketRow(paid.ticket.id)).paymentStatus, 'PAID');
});

test('O10 an opened payment that ended and is paid later: PAID; and a new try asks about it first', async () => {
  const { payment, ticket } = await opened();
  await agePayment(t, payment.id, 6);
  await settlement.verifyAndApply(payment.reference);
  assert.equal((await row(payment.id)).status, 'ABANDONED');
  t.terminal.pay(payment);
  const again = await start(ticket.id, { extra: { via: 'app' } });
  assert.deepEqual([again.status, (await ticketRow(ticket.id)).paymentStatus, (await rowsOf(ticket.id)).length], [409, 'PAID', 1]);
});

test('O11 no reference, request code or token in any log line of an opened payment', async () => {
  const { payment, ticket } = await opened();
  await see(payment.id);
  t.terminal.pay(payment);
  await settlement.verifyAndApply(payment.reference);
  assert.ok(t.logs.some((l) => l.includes(payment.reference) && l.includes('to be opened by the app')));
  for (const secret of [payment.terminalOfflineRef!, payment.gatewayReference!, ticket.token]) assert.ok(!t.logs.some((l) => l.includes(secret)));
});

// ------------------------------------- TERM-2 step 2: the operator is back in the booth app

const back = (id: string, user = booth()) => as(t, user, 'POST', `/payments/${id}/terminal/check`, {});
const asked = (reference: string) => t.terminal.calls.filter((c) => c === `verify ${reference}`).length;

test('R1 back in the app: Paystack is asked at once; paid there is SUCCESS and PAID in the same answer', async () => {
  const { payment, ticket } = await opened();
  const waiting = await back(payment.id);
  assert.deepEqual([waiting.status, waiting.body.status, asked(payment.reference)], [200, 'PENDING', 1]);
  assert.equal(waiting.body.terminal.offlineReference, payment.terminalOfflineRef);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
  await clearPending(t, booth());
  const paid = await opened();
  t.terminal.pay(paid.payment);
  const res = await back(paid.payment.id);
  assert.deepEqual([res.status, res.body.status, res.body.ticket.paymentStatus, asked(paid.payment.reference)], [200, 'SUCCESS', 'PAID', 1]);
  assert.equal(pushes().length, 0, 'asking sends nothing to the terminal');
});

test('R2 at most once in 5 seconds for one payment, however many ask together; the next payment has its own count', async () => {
  const { payment } = await opened();
  const many = await Promise.all([back(payment.id), back(payment.id), back(payment.id), back(payment.id)]);
  assert.deepEqual(many.map((r) => [r.status, r.body.status]), Array(4).fill([200, 'PENDING']));
  assert.equal(asked(payment.reference), 1);
  t.terminal.pay(payment);
  assert.equal((await back(payment.id)).body.status, 'PENDING', 'too soon: the answer is what we know, not an error');
  await new Promise((r) => setTimeout(r, 5200));
  assert.equal((await back(payment.id)).body.status, 'SUCCESS');
  assert.equal(asked(payment.reference), 2);
  const next = await opened();
  await back(next.payment.id);
  assert.equal(asked(next.payment.reference), 1);
});

test('R3 only the operator\'s own terminal payment: anyone else\'s, a Pay online payment or a bad id is 404 and asks nothing', async () => {
  const { payment } = await opened();
  t.terminal.pay(payment);
  const other = await addBoothOperator(t, `bk.${Date.now()}`);
  assert.equal((await back(payment.id, other.id)).status, 404);
  assert.equal((await back(payment.id, t.users.admin.id)).status, 403);
  assert.equal((await back('nonsense')).status, 404);
  assert.deepEqual([asked(payment.reference), (await row(payment.id)).status], [0, 'PENDING']);
  await clearPending(t, booth());
  const card = await startCard(t, booth(), { ticketId: (await makeTicket(t)).id });
  assert.equal((await back(card.body.id)).status, 404);
});

test('R4 a payment that ended is only shown: nothing is asked, nothing changes (the 24-hour re-check goes on by itself)', async () => {
  const { payment, ticket } = await opened();
  await t.prisma.payment.update({ where: { id: payment.id }, data: { status: 'ABANDONED' } });
  t.terminal.pay(payment);
  const res = await back(payment.id);
  assert.deepEqual([res.status, res.body.status, res.body.terminal.offlineReference, asked(payment.reference)], [200, 'ABANDONED', null, 0]);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
});

test('R5 no answer from Paystack changes nothing, even past the payment window', async () => {
  const { payment, ticket } = await opened();
  await agePayment(t, payment.id, 6);
  t.terminal.silent = true;
  const res = await back(payment.id);
  assert.deepEqual([res.status, res.body.status, asked(payment.reference)], [200, 'PENDING', 1]);
  const now = await row(payment.id);
  assert.deepEqual([now.status, now.attentionReason, now.paidAt], ['PENDING', null, null]);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
});

test('R6 another amount is not ours: never PAID, on the attention list, as by the timer', async () => {
  const { payment, ticket } = await opened();
  Object.assign(t.terminal.request(payment), { paid: true, status: 'success', pending_amount: 0, amount: payment.amountKobo - 100 });
  const res = await back(payment.id);
  assert.equal(res.status, 200);
  assert.notEqual(res.body.status, 'SUCCESS');
  assert.ok((await row(payment.id)).attentionReason);
  assert.equal((await ticketRow(ticket.id)).paymentStatus, 'UNPAID');
});

test('R7 without Redis nothing is asked and nothing fails: the timer still asks', async () => {
  const url = process.env.REDIS_URL;
  process.env.REDIS_URL = 'redis://127.0.0.1:1';
  const lock = new LockService();
  try {
    assert.equal(await lock.once('payment:check:x', 5000), false);
  } finally {
    process.env.REDIS_URL = url;
    await lock.onModuleDestroy();
  }
  const real = t.app.get(LockService);
  const id = randomBytes(8).toString('hex');
  assert.deepEqual([await real.once(`test:${id}`, 5000), await real.once(`test:${id}`, 5000)], [true, false]);
});
