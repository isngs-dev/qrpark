import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import {
  assertRefusedBy,
  assertUniqueRefused,
  attemptInRollback,
  buildFixture,
  rawInsertPayment,
  rawInsertTicket,
  rawMarkPaid,
  requireDatabase,
} from '../test-support/db';

/**
 * PAY-2, migration 0007: the database's own rules for a payment's provider
 * (conditions A1-A3), and the double-payment guards across providers.
 */

requireDatabase();
const prisma = new PrismaClient();
after(() => prisma.$disconnect());

test('A1: a Monnify DUPLICATE with its stored Monnify answer is accepted (control)', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    const cash = await rawInsertPayment(tx, fx, ticket.id, { method: 'CASH' });
    await rawMarkPaid(tx, ticket.id, cash.id);
    await rawInsertPayment(tx, fx, ticket.id, { provider: 'MONNIFY', status: 'DUPLICATE', gatewayEvent: true });
  });
  assert.equal(error, null);
});

test('A1: a DUPLICATE with no stored answer of its own gateway is refused (payment_duplicate_check)', async () => {
  for (const o of [
    { provider: 'MONNIFY' as const, gatewayEvent: false, paystackEvent: false },
    { provider: 'PAYSTACK' as const, gatewayEvent: false, paystackEvent: false },
  ]) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      await rawInsertPayment(tx, fx, ticket.id, { ...o, status: 'DUPLICATE' });
    });
    assertRefusedBy(error, 'payment_duplicate_check');
  }
});

test('A1: a Paystack DUPLICATE with its Paystack answer is still accepted (control, as before 0007)', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, ticket.id, { provider: 'PAYSTACK', status: 'DUPLICATE', paystackEvent: true });
  });
  assert.equal(error, null);
});

test('A2: a payment provider can never change once set (payment_guard)', async () => {
  for (const to of ['MONNIFY', 'PAYSTACK']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      const p = await rawInsertPayment(tx, fx, ticket.id, { provider: to === 'MONNIFY' ? 'PAYSTACK' : 'MONNIFY' });
      await tx.$executeRawUnsafe(`UPDATE payment SET provider = $2::payment_provider WHERE id = $1::uuid`, p.id, to);
    });
    assert.ok(error?.includes('payment provider cannot change'), `expected the guard, got: ${error}`);
  }
});

test('A2: gateway_reference may be set once, then never changes (payment_guard)', async () => {
  // NULL -> a value: allowed once (control).
  const once = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    const p = await rawInsertPayment(tx, fx, ticket.id, { provider: 'MONNIFY' });
    await tx.$executeRawUnsafe(`UPDATE payment SET gateway_reference = 'MNFY|1' WHERE id = $1::uuid`, p.id);
  });
  assert.equal(once, null);
  for (const to of ["'MNFY|2'", 'NULL']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      const p = await rawInsertPayment(tx, fx, ticket.id, { provider: 'MONNIFY', gatewayReference: 'MNFY|1' });
      await tx.$executeRawUnsafe(`UPDATE payment SET gateway_reference = ${to} WHERE id = $1::uuid`, p.id);
    });
    assert.ok(error?.includes('gateway_reference cannot change once set'), `expected the guard (to ${to}), got: ${error}`);
  }
});

test('A3: cash carries no provider, no gateway reference and no gateway answer (payment_cash_check)', async () => {
  for (const o of [{ provider: 'PAYSTACK' as const }, { gatewayReference: 'MNFY|1', provider: null }, { gatewayEvent: true, provider: null }]) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      await rawInsertPayment(tx, fx, ticket.id, { method: 'CASH', ...o });
    });
    assert.ok(error && /payment_cash_check|payment_provider_iff_not_cash/.test(error), `cash with ${JSON.stringify(o)} was not refused: ${error}`);
  }
});

test('a card payment must have a provider (payment_provider_iff_not_cash, was payment_provider_iff_card)', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, ticket.id, { provider: null });
  });
  assertRefusedBy(error, 'payment_provider_iff_not_cash');
});

test('one PENDING payment per operator holds across a Paystack and a Monnify payment', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const t1 = await rawInsertTicket(tx, fx);
    const t2 = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, t1.id, { provider: 'PAYSTACK' });
    await rawInsertPayment(tx, fx, t2.id, { provider: 'MONNIFY' });
  });
  assertUniqueRefused(error, 'operator_id');
});

test('one PENDING payment per ticket holds across providers too', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, ticket.id, { provider: 'PAYSTACK' });
    await rawInsertPayment(tx, fx, ticket.id, { provider: 'MONNIFY', operatorId: fx.adminId });
  });
  assertUniqueRefused(error, 'ticket_id');
});

test('a paymentReference is never reused, whichever provider (payment_reference_key)', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const t1 = await rawInsertTicket(tx, fx);
    const t2 = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, t1.id, { provider: 'PAYSTACK', status: 'ABANDONED', reference: 'QRP_0123456789abcdef01234567' });
    await rawInsertPayment(tx, fx, t2.id, { provider: 'MONNIFY', status: 'ABANDONED', reference: 'QRP_0123456789abcdef01234567' });
  });
  assertUniqueRefused(error, 'reference');
});
