import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient, type Prisma } from '@prisma/client';
import {
  assertRefusedBy,
  attemptInRollback,
  buildFixture,
  rawInsertPayment,
  rawInsertTicket,
  rawMarkPaid,
  requireDatabase,
} from '../test-support/db';

/**
 * TRANSFER-1, migration 0008: the database's own rules for the online method
 * (ONLINE becomes CARD or TRANSFER once, when Monnify confirms it) and for the
 * attention marks (never revenue, never a status or amount change).
 */

requireDatabase();
const prisma = new PrismaClient();
after(() => prisma.$disconnect());

const exec = (tx: Prisma.TransactionClient, sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params);

/** A PENDING Monnify ONLINE payment on a fresh ticket. */
async function online(tx: Prisma.TransactionClient, status = 'PENDING') {
  const fx = await buildFixture(tx);
  const ticket = await rawInsertTicket(tx, fx);
  const payment = await rawInsertPayment(tx, fx, ticket.id, { method: 'ONLINE', provider: 'MONNIFY', status });
  return { fx, ticket, payment };
}

/** ONLINE -> [method] with SUCCESS, as the settlement writes it (with Monnify's stored answer). */
const confirm = (tx: Prisma.TransactionClient, id: string, method: string, status = 'SUCCESS') =>
  exec(
    tx,
    `UPDATE payment SET method = $2::payment_method, status = $3::payment_status,
            paid_at = CASE WHEN $3 = 'SUCCESS' THEN now() END, gateway_event = '{"paymentStatus":"PAID"}'::jsonb
      WHERE id = $1::uuid`,
    id,
    method,
    status,
  );

// ------------------------------------------------------------------ the method

test('an ONLINE Monnify payment confirmed as CARD or TRANSFER is accepted, and its ticket can be PAID through it (control)', async () => {
  for (const method of ['CARD', 'TRANSFER']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const { ticket, payment } = await online(tx);
      await confirm(tx, payment.id, method);
      await rawMarkPaid(tx, ticket.id, payment.id);
    });
    assert.equal(error, null, method);
  }
});

test('condition 4: a late ABANDONED -> SUCCESS sets the method exactly once (ONLINE to CARD or TRANSFER); a second change is refused', async () => {
  for (const [first, second] of [['TRANSFER', 'CARD'], ['CARD', 'TRANSFER'], ['TRANSFER', 'ONLINE']]) {
    // Control: the late confirmation of an ABANDONED payment sets the method.
    const ok = await attemptInRollback(prisma, async (tx) => {
      const { payment } = await online(tx, 'ABANDONED');
      await confirm(tx, payment.id, first);
      const [row] = await tx.$queryRawUnsafe<Array<{ method: string }>>(`SELECT method::text AS method FROM payment WHERE id = $1::uuid`, payment.id);
      assert.equal(row.method, first);
    });
    assert.equal(ok, null, `${first}: ${ok}`);
    // The second change, after it was confirmed, is refused.
    const error = await attemptInRollback(prisma, async (tx) => {
      const { payment } = await online(tx, 'ABANDONED');
      await confirm(tx, payment.id, first);
      await exec(tx, `UPDATE payment SET method = $2::payment_method WHERE id = $1::uuid`, payment.id, second);
    });
    assertRefusedBy(error, 'payment method cannot change');
  }
});

test('ONLINE -> TRANSFER (or CARD) without the confirmation in the same update is refused (payment_guard)', async () => {
  for (const status of ['PENDING', 'ABANDONED', 'FAILED']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const { payment } = await online(tx, status);
      await exec(tx, `UPDATE payment SET method = 'TRANSFER' WHERE id = $1::uuid`, payment.id);
    });
    assert.ok(error && /payment method cannot change|payment_transfer_confirmed_check/.test(error), `${status}: ${error}`);
  }
  const error = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx);
    await exec(tx, `UPDATE payment SET method = 'CARD' WHERE id = $1::uuid`, payment.id);
  });
  assertRefusedBy(error, 'payment method cannot change');
});

test('a CARD payment never becomes TRANSFER, and a Paystack payment is never ONLINE or TRANSFER', async () => {
  const cardToTransfer = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    const p = await rawInsertPayment(tx, fx, ticket.id, { method: 'CARD', provider: 'MONNIFY' });
    await confirm(tx, p.id, 'TRANSFER');
  });
  assertRefusedBy(cardToTransfer, 'payment method cannot change');
  for (const method of ['ONLINE', 'TRANSFER']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      await rawInsertPayment(tx, fx, ticket.id, { method: method as 'ONLINE', provider: 'PAYSTACK', status: method === 'TRANSFER' ? 'SUCCESS' : 'PENDING' });
    });
    assertRefusedBy(error, 'payment_method_provider_check');
  }
});

test('ONLINE is never SUCCESS or DUPLICATE; TRANSFER exists only once confirmed', async () => {
  for (const status of ['SUCCESS', 'DUPLICATE']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      await rawInsertPayment(tx, fx, ticket.id, { method: 'ONLINE', provider: 'MONNIFY', status, gatewayEvent: true });
    });
    // DUPLICATE is also refused by payment_duplicate_check (CARD or TRANSFER only); either rule refuses it.
    assert.ok(error && (error.includes('payment_online_unconfirmed_check') || (status === 'DUPLICATE' && error.includes('payment_duplicate_check'))), `${status}: ${error}`);
  }
  for (const status of ['PENDING', 'ABANDONED', 'FAILED']) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const ticket = await rawInsertTicket(tx, fx);
      await rawInsertPayment(tx, fx, ticket.id, { method: 'TRANSFER', provider: 'MONNIFY', status });
    });
    assertRefusedBy(error, 'payment_transfer_confirmed_check');
  }
});

test('a TRANSFER DUPLICATE with Monnify\'s stored answer is accepted (control); cash has no gateway', async () => {
  const ok = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    const cash = await rawInsertPayment(tx, fx, ticket.id, { method: 'CASH' });
    await rawMarkPaid(tx, ticket.id, cash.id);
    await rawInsertPayment(tx, fx, ticket.id, { method: 'TRANSFER', provider: 'MONNIFY', status: 'DUPLICATE', gatewayEvent: true });
  });
  assert.equal(ok, null);
  const error = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    await rawInsertPayment(tx, fx, ticket.id, { method: 'CASH', provider: 'MONNIFY' });
  });
  assert.ok(error && /payment_provider_iff_not_cash|payment_cash_check/.test(error), String(error));
});

// ------------------------------------------------------------------ attention

const mark = (tx: Prisma.TransactionClient, id: string, reason = 'PART_PAYMENT', kobo: number | null = 10_000) =>
  exec(
    tx,
    `UPDATE payment SET attention_reason = $2::payment_attention_reason, attention_at = now(), attention_amount_paid_kobo = $3 WHERE id = $1::uuid`,
    id,
    reason,
    kobo,
  );
const handle = async (tx: Prisma.TransactionClient, id: string, fx: { adminId: string }) =>
  exec(tx, `UPDATE payment SET attention_resolved_at = now(), attention_resolved_by = $2::uuid, attention_note = 'refunded' WHERE id = $1::uuid`, id, fx.adminId);

test('attention: a mark, then "handled off-system", on a finished (ABANDONED) payment is accepted (control)', async () => {
  const error = await attemptInRollback(prisma, async (tx) => {
    const { fx, payment } = await online(tx);
    await mark(tx, payment.id);
    await exec(tx, `UPDATE payment SET status = 'ABANDONED' WHERE id = $1::uuid`, payment.id);
    await handle(tx, payment.id, fx);
  });
  assert.equal(error, null);
});

test('attention (condition 2): the mark and the "handled" mark can never change status or amount', async () => {
  const cases: Array<[string, string]> = [
    // mark + status in one update
    [`UPDATE payment SET attention_reason = 'PART_PAYMENT', attention_at = now(), status = 'FAILED' WHERE id = $1::uuid`, 'an attention mark cannot change'],
    // handled + status in one update (on a marked payment)
    [`UPDATE payment SET attention_resolved_at = now(), attention_resolved_by = (SELECT operator_id FROM payment WHERE id = $1::uuid), status = 'FAILED' WHERE id = $1::uuid`, 'an attention mark cannot change'],
    // handled + amount
    [`UPDATE payment SET attention_resolved_at = now(), attention_resolved_by = (SELECT operator_id FROM payment WHERE id = $1::uuid), amount_kobo = 1 WHERE id = $1::uuid`, 'amount_kobo cannot change'],
  ];
  for (const [i, [sql, expected]] of cases.entries()) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const { payment } = await online(tx, 'ABANDONED');
      if (i > 0) await mark(tx, payment.id);
      await exec(tx, sql, payment.id);
    });
    assertRefusedBy(error, expected);
  }
});

test('attention: once handled it is frozen, and a mark cannot be removed', async () => {
  const frozen = await attemptInRollback(prisma, async (tx) => {
    const { fx, payment } = await online(tx, 'ABANDONED');
    await mark(tx, payment.id);
    await handle(tx, payment.id, fx);
    await mark(tx, payment.id, 'OVER_PAYMENT', 99_999);
  });
  assertRefusedBy(frozen, 'its attention mark cannot change');
  const removed = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx, 'ABANDONED');
    await mark(tx, payment.id);
    await exec(tx, `UPDATE payment SET attention_reason = NULL, attention_at = NULL, attention_amount_paid_kobo = NULL WHERE id = $1::uuid`, payment.id);
  });
  assertRefusedBy(removed, 'an attention mark cannot be removed');
});

test('attention (condition 3): never on a SUCCESS or DUPLICATE payment, so never revenue; and a marked payment never becomes SUCCESS', async () => {
  const onSuccess = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx);
    await confirm(tx, payment.id, 'TRANSFER');
    await mark(tx, payment.id);
  });
  assertRefusedBy(onSuccess, 'payment_attention_check');
  const thenSuccess = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx);
    await mark(tx, payment.id);
    await confirm(tx, payment.id, 'TRANSFER');
  });
  assertRefusedBy(thenSuccess, 'payment_attention_check');
});

test('attention: Monnify payments only; reason and time together; handled needs who', async () => {
  const paystack = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    const p = await rawInsertPayment(tx, fx, ticket.id, { method: 'CARD', provider: 'PAYSTACK' });
    await mark(tx, p.id);
  });
  assertRefusedBy(paystack, 'payment_attention_check');
  const noTime = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx);
    await exec(tx, `UPDATE payment SET attention_reason = 'REJECTED' WHERE id = $1::uuid`, payment.id);
  });
  assertRefusedBy(noTime, 'payment_attention_check');
  const noWho = await attemptInRollback(prisma, async (tx) => {
    const { payment } = await online(tx);
    await mark(tx, payment.id);
    await exec(tx, `UPDATE payment SET attention_resolved_at = now() WHERE id = $1::uuid`, payment.id);
  });
  assertRefusedBy(noWho, 'payment_attention_check');
});

test('transfer window: 5-40 minutes, default 15 (site_setting_transfer_window_minutes_check)', async () => {
  for (const minutes of [4, 41, 0]) {
    const error = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await exec(tx, `UPDATE site_setting SET transfer_window_minutes = $2 WHERE site_id = $1::uuid`, fx.siteId, minutes);
    });
    assertRefusedBy(error, 'site_setting_transfer_window_minutes_check');
  }
  const ok = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const [row] = await tx.$queryRawUnsafe<Array<{ m: number }>>(`SELECT transfer_window_minutes AS m FROM site_setting WHERE site_id = $1::uuid`, fx.siteId);
    assert.equal(row.m, 15);
    await exec(tx, `UPDATE site_setting SET transfer_window_minutes = 40 WHERE site_id = $1::uuid`, fx.siteId);
  });
  assert.equal(ok, null);
});
