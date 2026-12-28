import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { bootTestApp, type TestApp } from '../test-support/app';
import { Queue } from 'bullmq';
import { newKey } from '../test-support/payments';
import { as, makeTicket } from '../test-support/tickets';
import { ReconciliationService } from './reconciliation.service';

/**
 * TERM-1 step 2: the timer. The 2-minute sweep asks about every PENDING
 * terminal payment, and keeps re-asking about an ENDED one that was pushed:
 * every sweep for 30 minutes, then once in each 15 minutes, for 24 hours.
 * "Did the terminal receive it" is asked by a job of its own.
 */

let t: TestApp;
let jobs: ReconciliationService;
before(async () => {
  t = await bootTestApp({ captureLogs: true });
  jobs = t.app.get(ReconciliationService);
  await t.prisma.gate.update({ where: { id: t.boothGateId }, data: { cardTerminalId: `T${randomBytes(6).toString('hex')}` } });
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalCustomerCode: 'CUS_test1', terminalPaymentsEnabled: true } });
});
after(() => t?.close());
beforeEach(async () => {
  t.terminal.reset();
  // Earlier rows must not take part.
  await t.prisma.payment.updateMany({ where: { siteId: t.siteId, status: 'PENDING' }, data: { status: 'ABANDONED' } });
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET updated_at = now() - interval '3 days' WHERE site_id = $1::uuid AND status IN ('ABANDONED','FAILED')`, t.siteId);
});

const row = (id: string) => t.prisma.payment.findUniqueOrThrow({ where: { id } });
const asks = (reference: string) => t.terminal.calls.filter((c) => c === `verify ${reference}`).length;

async function started() {
  const ticket = await makeTicket(t);
  const res = await as(t, t.users.booth.id, 'POST', '/payments/terminal', { ticketId: ticket.id, idempotencyKey: newKey() });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  t.terminal.calls.length = 0;
  return { ticket, payment: await row(res.body.id) };
}
const ended = async (id: string, minutesAgo: number, status: 'ABANDONED' | 'FAILED' = 'ABANDONED') => {
  await t.prisma.payment.update({ where: { id }, data: { status } });
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET updated_at = now() - make_interval(secs => $1) WHERE id = $2::uuid`, minutesAgo * 60 + 5, id);
};

test('W1 the sweep settles a PENDING terminal payment, and ends an unpaid one at the window', async () => {
  const a = await started();
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '30 seconds' WHERE id = $1::uuid`, a.payment.id);
  t.terminal.pay(a.payment);
  await jobs.sweep();
  assert.equal((await row(a.payment.id)).status, 'SUCCESS');
  const b = await started();
  await t.prisma.$executeRawUnsafe(`UPDATE payment SET created_at = now() - interval '6 minutes' WHERE id = $1::uuid`, b.payment.id);
  await jobs.sweep();
  assert.equal((await row(b.payment.id)).status, 'ABANDONED');
  assert.equal(asks(b.payment.reference), 1, 'asked once in that sweep');
});

test('W2 an ended one: every sweep for 30 minutes, then in the first 2 minutes of each 15, until 24 hours; never after', async () => {
  const { payment } = await started();
  const cases: Array<[number, number]> = [
    [0, 1], [7, 1], [29, 1],
    [30.5, 1], [33, 0], [44, 0], [45, 1], [46, 1], [47, 0], [60 * 8, 1], [60 * 8 + 5, 0], [60 * 23 + 45, 1], [60 * 23 + 50, 0],
    [60 * 24 + 1, 0], [60 * 48, 0],
  ];
  for (const status of ['ABANDONED', 'FAILED'] as const) {
    for (const [minutes, want] of cases) {
      await ended(payment.id, minutes, status);
      t.terminal.calls.length = 0;
      await jobs.sweep();
      assert.equal(asks(payment.reference), want, `${status} ${minutes} minutes after it ended`);
      assert.equal((await row(payment.id)).status, status);
    }
  }
});

test('W3 paid 23 hours 45 minutes after it was abandoned: the sweep finds it, SUCCESS and PAID', async () => {
  const { payment, ticket } = await started();
  await ended(payment.id, 60 * 23 + 45);
  t.terminal.pay(payment);
  await jobs.sweep();
  assert.equal((await row(payment.id)).status, 'SUCCESS');
  assert.equal((await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).paymentStatus, 'PAID');
});

test('W4 one that was never pushed is not re-asked', async () => {
  t.terminal.onCreate = () => ({ outcome: 'refused', data: null });
  const res = await as(t, t.users.booth.id, 'POST', '/payments/terminal', { ticketId: (await makeTicket(t)).id, idempotencyKey: newKey() });
  const payment = await row(res.body.paymentId);
  assert.deepEqual([res.status, payment.status, payment.terminalPushedAt], [502, 'ABANDONED', null]);
  t.terminal.calls.length = 0;
  await jobs.sweep();
  assert.equal(asks(payment.reference), 0);
});

test('W7 TERM-2: one the booth app opened, never pushed, is re-asked for 24 hours like a pushed one', async () => {
  const ticket = await makeTicket(t);
  const res = await as(t, t.users.booth.id, 'POST', '/payments/terminal', { ticketId: ticket.id, idempotencyKey: newKey(), via: 'app' });
  assert.equal(res.status, 201);
  assert.ok(!t.terminal.calls.some((c) => c.startsWith('push ')));
  const payment = await row(res.body.id);
  await ended(payment.id, 60 * 23 + 45);
  t.terminal.pay(payment);
  await jobs.sweep();
  assert.equal((await row(payment.id)).status, 'SUCCESS');
  assert.equal((await t.prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).paymentStatus, 'PAID');
});

test('W5 delivery: recorded when Paystack says so, once; no answer or "no" records nothing', async () => {
  const { payment } = await started();
  for (const answer of [null, false]) {
    t.terminal.delivered = answer;
    await jobs.checkDelivery(payment.reference);
    assert.equal((await row(payment.id)).terminalDeliveredAt, null);
  }
  t.terminal.delivered = true;
  await jobs.checkDelivery(payment.reference);
  assert.ok((await row(payment.id)).terminalDeliveredAt);
  assert.equal((await row(payment.id)).status, 'PENDING', 'delivered is not paid');
  t.terminal.calls.length = 0;
  await jobs.checkDelivery(payment.reference);
  assert.deepEqual(t.terminal.calls, []);
});

test('W6 the real timer: with the jobs on, nobody calls the sweep, and an ended payment paid late becomes PAID; a push is asked about by its own job', async () => {
  // Jobs are off in every other test, so this is the only worker on the test Redis.
  const url = new URL(process.env.REDIS_URL ?? 'redis://localhost:6380');
  const queue = new Queue('qrpark-payments', { connection: { host: url.hostname, port: Number(url.port || 6379) } });
  await queue.obliterate({ force: true });
  const late = await started();
  await ended(late.payment.id, 60 * 8);
  t.terminal.pay(late.payment);
  process.env.DISABLE_JOBS = '0';
  try {
    await jobs.onModuleInit();
    const until = async (what: string, done: () => Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await done()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`not within 10 seconds: ${what}`);
    };
    await until('the late payment settled by the sweep', async () => (await row(late.payment.id)).status === 'SUCCESS');
    const timers = await queue.getJobSchedulers();
    assert.deepEqual(timers.map((s) => [s.name, Number(s.every)]), [['sweep', 120_000]]);
    const fresh = await started();
    const waiting = (await queue.getJobs(['delayed'])).filter((j) => j.data.reference === fresh.payment.reference);
    assert.deepEqual(waiting.filter((j) => j.name === 'verify').map((j) => j.opts.delay).sort((a, b) => a! - b!), [15_000, 30_000, 45_000, 60_000, 90_000, 120_000, 180_000, 240_000]);
    assert.ok(waiting.every((j) => j.opts.removeOnComplete === true && j.opts.removeOnFail === 50));
    await until('delivery recorded by its job', async () => (await row(fresh.payment.id)).terminalDeliveredAt !== null);
  } finally {
    process.env.DISABLE_JOBS = '1';
    await jobs.onModuleDestroy();
    await queue.obliterate({ force: true });
    await queue.close();
  }
});
