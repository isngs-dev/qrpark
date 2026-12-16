import { randomBytes, randomUUID } from 'node:crypto';
import type { TestApp } from './app';
import { makeTicket } from './tickets';
import { paidPass } from './passes';

/** TOUT-1 test helpers. */

/**
 * A booth cash payment written by SQL with a chosen paid_at (the API only ever uses the database
 * clock). Its ticket is issued a minute before, so the day boundaries can be tested at fixed instants.
 */
export async function cashAt(t: TestApp, paidAt: string, operatorId?: string) {
  const tk = await makeTicket(t, { issuedAt: new Date(new Date(paidAt).getTime() - 60_000).toISOString() });
  const [{ id }] = await t.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO payment (id, site_id, ticket_id, method, reference, idempotency_key, operator_id, gate_id, device_ref, amount_kobo, status, paid_at, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'CASH', $3, $4, $5::uuid, $6::uuid, 'test-booth-device', $7::int, 'SUCCESS', $8::timestamptz, now())
     RETURNING id::text`,
    t.siteId, tk.id, `QRP_${randomBytes(12).toString('hex')}`, randomUUID(), operatorId ?? t.users.booth.id, t.boothGateId, tk.feeKobo, paidAt,
  );
  await t.prisma.$executeRawUnsafe(
    `UPDATE ticket SET payment_status = 'PAID', paid_payment_id = $2::uuid, paid_at = $3::timestamptz WHERE id = $1::uuid`,
    tk.id, id, paidAt,
  );
  return { ...tk, paymentId: id };
}

/** A batch recorded by SQL at a chosen instant (the API starts a batch on the database clock). */
export async function batchAt(t: TestApp, seq: number, startedAt: string, size = 50, includePassCash = false) {
  await t.prisma.$executeRawUnsafe(
    `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_at, started_by, idempotency_key, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::int, $3::int, $4::boolean, $5::timestamptz, $6::uuid, $7, now())`,
    t.siteId, seq, size, includePassCash, startedAt, t.users.admin.id, randomUUID(),
  );
}

/** TOUT-2: a CARD SUCCESS ticket payment at a chosen instant (never counted as cash). */
export async function cardAt(t: TestApp, paidAt: string) {
  const tk = await makeTicket(t, { issuedAt: new Date(new Date(paidAt).getTime() - 60_000).toISOString() });
  const [{ id }] = await t.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO payment (id, site_id, ticket_id, method, reference, idempotency_key, operator_id, gate_id, device_ref, amount_kobo, status, paid_at, paystack_event, updated_at, provider)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'CARD', $3, $4, $5::uuid, $6::uuid, 'test-booth-device', $7::int, 'SUCCESS', $8::timestamptz, '{"reference":"x"}'::jsonb, now(), 'PAYSTACK')
     RETURNING id::text`,
    t.siteId, tk.id, `QRP_${randomBytes(12).toString('hex')}`, randomUUID(), t.users.booth.id, t.boothGateId, tk.feeKobo, paidAt,
  );
  await t.prisma.$executeRawUnsafe(
    `UPDATE ticket SET payment_status = 'PAID', paid_payment_id = $2::uuid, paid_at = $3::timestamptz WHERE id = $1::uuid`,
    tk.id, id, paidAt,
  );
  return tk;
}

/**
 * TOUT-2: a pass cash payment at a chosen instant. The pass is created and its cash confirmed
 * through the real portal API (paidPass, ₦15,000); then, in a test-only transaction with the
 * triggers off (the payment guard keeps paid_at fixed), its paid_at is moved to [paidAt].
 */
export async function passCashAt(t: TestApp, paidAt: string, holderName = 'Day Wise Pass') {
  const p = await paidPass(t, holderName);
  await t.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
    await tx.$executeRawUnsafe(
      `UPDATE payment SET paid_at = $2::timestamptz
        WHERE method = 'CASH' AND status = 'SUCCESS' AND pass_period_id IN (SELECT id FROM pass_period WHERE pass_id = $1::uuid)`,
      p.passId, paidAt,
    );
  });
  return { kobo: 1_500_000 };
}
