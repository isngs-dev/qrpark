import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  assertRefusedBy,
  assertUniqueRefused,
  attemptInRollback,
  buildFixture,
  fakeToken,
  rawInsertTicket,
  requireDatabase,
  type Fixture,
} from '../test-support/db';

/**
 * PASS-1: the database's own pass rules (0009_passes), written with RAW SQL
 * so nothing in the app stands between the row and the rule. Every test runs
 * in a transaction that is rolled back. Each names the rule it proves; its
 * fail-when-removed run is in .evidence/PASS-1.txt.
 */

requireDatabase();
const prisma = new PrismaClient();
before(async () => {
  await prisma.$connect();
});
after(async () => {
  await prisma.$disconnect();
});

type Tx = Prisma.TransactionClient;

async function one<T>(tx: Tx, sql: string, ...args: unknown[]): Promise<T> {
  const rows = await tx.$queryRawUnsafe<T[]>(sql, ...args);
  return rows[0];
}

async function customerCategory(tx: Tx, fx: Fixture, o: { months?: number[]; receipt?: boolean } = {}) {
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO customer_category (id, site_id, code, name, allowed_months, receipt_required, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2, 'Test', $3::int[], $4, now()) RETURNING id::text`,
    fx.siteId,
    `CC_${randomBytes(4).toString('hex').toUpperCase()}`,
    o.months ?? [1, 3, 6, 12],
    o.receipt ?? false,
  );
  return r.id;
}

async function storedFile(tx: Tx, fx: Fixture) {
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO stored_file (id, site_id, kind, content_type, size_bytes, sha256, uploaded_by)
     VALUES (gen_random_uuid(), $1::uuid, 'PASS_RECEIPT', 'image/png', 10, $2, $3::uuid) RETURNING id::text`,
    fx.siteId,
    randomBytes(32).toString('hex'),
    fx.adminId,
  );
  return r.id;
}

async function pass(tx: Tx, fx: Fixture, cc: string, plate = 'ABC 123', o: { receiptFileId?: string } = {}) {
  const norm = plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO pass (id, site_id, holder_name, phone, email, plate, plate_norm, vehicle_category_id, customer_category_id,
       receipt_file_id, created_by, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, 'Ada Obi', '+2348012345678', 'ada@example.com', $2, $3, $4::uuid, $5::uuid,
       $6::uuid, $7::uuid, now()) RETURNING id::text`,
    fx.siteId,
    plate,
    norm,
    fx.categoryId,
    cc,
    o.receiptFileId ?? null,
    fx.adminId,
  );
  return r.id;
}

async function period(
  tx: Tx,
  fx: Fixture,
  passId: string,
  seq: number,
  o: { months?: number; amount?: number; imported?: { start: string; end: string } } = {},
) {
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO pass_period (id, pass_id, site_id, seq, months, amount_kobo, status, start_date, end_date, import_batch_id, created_by, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, (SELECT site_id FROM pass WHERE id = $1::uuid), $2::int, $3::int, $4::int, $5::pass_period_status, $6::date, $7::date,
       $8::uuid, $9::uuid, now()) RETURNING id::text`,
    passId,
    seq,
    o.months ?? 1,
    o.amount ?? 1_000_000,
    o.imported ? 'IMPORTED' : 'UNPAID',
    o.imported?.start ?? null,
    o.imported?.end ?? null,
    o.imported ? (await one<{ id: string }>(tx, 'SELECT gen_random_uuid()::text AS id')).id : null,
    fx.adminId,
  );
  return r.id;
}

async function passPayment(
  tx: Tx,
  fx: Fixture,
  periodId: string,
  o: { amount?: number; status?: string; method?: 'CASH' | 'ONLINE'; operatorId?: string; gateId?: string | null } = {},
) {
  const method = o.method ?? 'CASH';
  const status = o.status ?? (method === 'CASH' ? 'SUCCESS' : 'PENDING');
  const amount = o.amount ?? (await one<{ a: number }>(tx, `SELECT amount_kobo AS a FROM pass_period WHERE id = $1::uuid`, periodId)).a;
  // PASS-2: a pass payment that is not cash comes from a link (payment_pass_link_check).
  const link = method === 'ONLINE' ? await payLink(tx, fx, periodId) : null;
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO payment (id, site_id, pass_period_id, method, reference, idempotency_key, operator_id, gate_id, device_ref,
       amount_kobo, status, paid_at, updated_at, provider, pass_pay_link_id)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::payment_method, $4, $5, $6::uuid, $7::uuid, 'admin-portal',
       $8::int, $9::payment_status, CASE WHEN $9 = 'SUCCESS' THEN now() END, now(),
       CASE WHEN $3 = 'ONLINE' THEN 'MONNIFY'::payment_provider END, $10::uuid)
     RETURNING id::text`,
    fx.siteId,
    periodId,
    method,
    `QRP_${randomBytes(12).toString('hex')}`,
    randomBytes(16).toString('hex'),
    o.operatorId ?? fx.adminId,
    o.gateId ?? null,
    amount,
    status,
    link,
  );
  return r.id;
}

/** PASS-2: a payment link for the period (a live one replaced); its token hash is random. */
async function payLink(tx: Tx, fx: Fixture, periodId: string) {
  await tx.$executeRawUnsafe(
    `UPDATE pass_pay_link SET revoked_at = now(), revoked_by = $2::uuid, revoked_reason = 'REPLACED'
      WHERE pass_period_id = $1::uuid AND revoked_at IS NULL AND used_at IS NULL`,
    periodId,
    fx.adminId,
  );
  const r = await one<{ id: string }>(
    tx,
    `INSERT INTO pass_pay_link (id, site_id, pass_period_id, token_hash, created_by)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4::uuid) RETURNING id::text`,
    fx.siteId,
    periodId,
    randomBytes(32).toString('hex'),
    fx.adminId,
  );
  return r.id;
}

/** UNPAID -> PAID through the payment; returns the dates THE DATABASE set. */
async function markPaid(tx: Tx, periodId: string, paymentId: string, tryDates?: { start: string; end: string }) {
  return one<{ start: string; end: string }>(
    tx,
    `UPDATE pass_period SET status = 'PAID', paid_payment_id = $2::uuid, start_date = $3::date, end_date = $4::date, updated_at = now()
      WHERE id = $1::uuid RETURNING start_date::text AS start, end_date::text AS "end"`,
    periodId,
    paymentId,
    tryDates?.start ?? null,
    tryDates?.end ?? null,
  );
}

async function today(tx: Tx): Promise<string> {
  return (await one<{ d: string }>(tx, 'SELECT lagos_today()::text AS d')).d;
}
async function addDays(tx: Tx, day: string, n: number): Promise<string> {
  return (await one<{ d: string }>(tx, 'SELECT ($1::date + $2::int)::text AS d', day, n)).d;
}
async function periodEnd(tx: Tx, start: string, months: number): Promise<string> {
  return (await one<{ d: string }>(tx, 'SELECT pass_period_end($1::date, $2::int)::text AS d', start, months)).d;
}

/** Runs in a rolled-back transaction and fails the test on any database error. */
async function inRollback(fn: (tx: Tx, fx: Fixture) => Promise<void>) {
  const failure = await attemptInRollback(prisma, async (tx) => fn(tx, await buildFixture(tx)));
  assert.equal(failure, null, failure ?? '');
}

// ------------------------------------------------------------------- plates

test('P1 one pass per plate: "abc-123" is refused while "ABC 123" holds it (unique pass_one_per_plate)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const cc = await customerCategory(tx, fx);
    await pass(tx, fx, cc, 'ABC 123');
    await pass(tx, fx, cc, 'abc-123');
  });
  assertUniqueRefused(refused, 'site_id, plate_norm');
});

test('P1 (condition 1) an EXPIRED pass still holds its plate: a new pass for it is refused', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const cc = await customerCategory(tx, fx);
    const p = await pass(tx, fx, cc, 'EXP 1');
    await period(tx, fx, p, 1, { imported: { start: '2025-01-01', end: '2025-01-31' } });
    await pass(tx, fx, cc, 'EXP-1');
  });
  assertUniqueRefused(refused, 'site_id, plate_norm');
});

test('P1 two creates for one plate at the same moment, on two connections: exactly one commits', async () => {
  // Committed rows (a fixture site of its own): the race needs two real transactions.
  const fx = await prisma.$transaction((tx) => buildFixture(tx));
  const cc = await prisma.$transaction((tx) => customerCategory(tx, fx));
  const clients = [new PrismaClient(), new PrismaClient()];
  try {
    const results = await Promise.allSettled(
      clients.map((c, i) =>
        c.$transaction(
          async (tx) => {
            await pass(tx, fx, cc, i === 0 ? 'RACE 1' : 'race-1');
            // Hold the transaction open so both inserts are in flight together.
            await new Promise((r) => setTimeout(r, 400));
          },
          { timeout: 20_000 },
        ),
      ),
    );
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    assert.equal(refused.length, 1, `expected exactly one refusal, got ${refused.length}`);
    assertUniqueRefused((refused[0].reason as Error).message, 'site_id, plate_norm');
    const n = await one<{ n: number }>(prisma as unknown as Tx, `SELECT count(*)::int AS n FROM pass WHERE site_id = $1::uuid AND plate_norm = 'RACE1'`, fx.siteId);
    assert.equal(n.n, 1);
  } finally {
    await Promise.all(clients.map((c) => c.$disconnect()));
  }
});

test('P2 a cancelled pass frees its plate', async () => {
  await inRollback(async (tx, fx) => {
    const cc = await customerCategory(tx, fx);
    const first = await pass(tx, fx, cc, 'FREE 1');
    await period(tx, fx, first, 1);
    await tx.$executeRawUnsafe(
      `UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'typo' WHERE id = $1::uuid`,
      first,
      fx.adminId,
    );
    await pass(tx, fx, cc, 'free-1');
  });
});

test('plate_norm must be the plate without spaces, dashes or case (pass_plate_norm_check)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const cc = await customerCategory(tx, fx);
    await tx.$executeRawUnsafe(
      `INSERT INTO pass (id, site_id, holder_name, phone, email, plate, plate_norm, vehicle_category_id, customer_category_id, created_by, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, 'A', '08012345678', 'a@b.co', 'ABC 123', 'XYZ999', $2::uuid, $3::uuid, $4::uuid, now())`,
      fx.siteId,
      fx.categoryId,
      cc,
      fx.adminId,
    );
  });
  assertRefusedBy(refused, 'pass_plate_norm_check');
});

// ------------------------------------------------------------------ receipts

test('P3 a category that requires a receipt refuses a pass without one (pass_insert_guard)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const cc = await customerCategory(tx, fx, { months: [12], receipt: true });
    await pass(tx, fx, cc, 'SHOP 1');
  });
  assertRefusedBy(refused, 'requires a receipt image');
  await inRollback(async (tx, fx) => {
    const cc = await customerCategory(tx, fx, { months: [12], receipt: true });
    await pass(tx, fx, cc, 'SHOP 1', { receiptFileId: await storedFile(tx, fx) });
  });
});

test('a stored receipt never changes and is never deleted (stored_file_frozen)', async () => {
  for (const sql of [`UPDATE stored_file SET size_bytes = 11 WHERE id = $1::uuid`, `DELETE FROM stored_file WHERE id = $1::uuid`]) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const id = await storedFile(tx, fx);
      await tx.$executeRawUnsafe(sql, id);
    });
    assertRefusedBy(refused, 'stored_file rows never change or go');
  }
});

test('condition 4: a stored receipt is JPEG or PNG and at most 5 MB (stored_file checks)', async () => {
  for (const [type, size, name] of [
    ['image/gif', 10, 'stored_file_content_type_check'],
    ['image/png', 5 * 1024 * 1024 + 1, 'stored_file_size_check'],
  ] as const) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await tx.$executeRawUnsafe(
        `INSERT INTO stored_file (id, site_id, kind, content_type, size_bytes, sha256, uploaded_by)
         VALUES (gen_random_uuid(), $1::uuid, 'PASS_RECEIPT', $2, $3::int, $4, $5::uuid)`,
        fx.siteId,
        type,
        size,
        randomBytes(32).toString('hex'),
        fx.adminId,
      );
    });
    assertRefusedBy(refused, name);
  }
});

// ------------------------------------------------------------------- amounts

test('P5 a period amount is a positive whole number of kobo (pass_period_amount_kobo_check)', async () => {
  for (const amount of [0, -100]) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx, await customerCategory(tx, fx));
      await period(tx, fx, p, 1, { amount });
    });
    assertRefusedBy(refused, 'pass_period_amount_kobo_check');
  }
});

test('P7 the amount is frozen once any payment exists for the period, even an ABANDONED one (pass_period_guard)', async () => {
  for (const status of ['SUCCESS', 'ABANDONED'] as const) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx, await customerCategory(tx, fx));
      const pp = await period(tx, fx, p, 1);
      await passPayment(tx, fx, pp, { method: status === 'SUCCESS' ? 'CASH' : 'ONLINE', status });
      await tx.$executeRawUnsafe(`UPDATE pass_period SET amount_kobo = 999 WHERE id = $1::uuid`, pp);
    });
    assertRefusedBy(refused, 'frozen once a payment exists');
  }
  // Before any payment it may change.
  await inRollback(async (tx, fx) => {
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await tx.$executeRawUnsafe(`UPDATE pass_period SET amount_kobo = 999 WHERE id = $1::uuid`, pp);
  });
});

test('P9 a pass payment amount must equal its period amount (payment_pass_period_id_amount_kobo_fkey)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1, { amount: 1_000_000 });
    await passPayment(tx, fx, pp, { amount: 999_999 });
  });
  assertRefusedBy(refused, 'payment_pass_period_id_amount_kobo_fkey');
});

// ------------------------------------------------------------------ payments

test('P10 at most one SUCCESS payment per pass period (payment_one_success_per_pass_period)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await passPayment(tx, fx, pp);
    await passPayment(tx, fx, pp);
  });
  assertUniqueRefused(refused, 'pass_period_id');
});

test('at most one PENDING payment per pass period (payment_one_pending_per_pass_period)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await passPayment(tx, fx, pp, { method: 'ONLINE' });
    await passPayment(tx, fx, pp, { method: 'ONLINE' });
  });
  assertUniqueRefused(refused, 'pass_period_id');
});

test('P11 an admin\'s PENDING pass payments do not block each other; a booth operator keeps one PENDING ticket payment', async () => {
  await inRollback(async (tx, fx) => {
    const cc = await customerCategory(tx, fx);
    for (const plate of ['ONE 1', 'TWO 2']) {
      const pp = await period(tx, fx, await pass(tx, fx, cc, plate), 1);
      await passPayment(tx, fx, pp, { method: 'ONLINE' });
    }
  });
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    for (let i = 0; i < 2; i++) {
      const t = await rawInsertTicket(tx, fx);
      await tx.$executeRawUnsafe(
        `INSERT INTO payment (id, site_id, ticket_id, method, reference, idempotency_key, operator_id, gate_id, device_ref, amount_kobo, status, updated_at, provider)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'CARD', $3, $4, $5::uuid, $6::uuid, 'd', $7::int, 'PENDING', now(), 'PAYSTACK')`,
        fx.siteId,
        t.id,
        `QRP_${randomBytes(12).toString('hex')}`,
        randomBytes(16).toString('hex'),
        fx.boothOpId,
        fx.boothGateId,
        50_000,
      );
    }
  });
  assertUniqueRefused(refused, 'operator_id');
});

test('P12 only an ADMIN takes a pass payment (payment_pass_insert_guard)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    await passPayment(tx, fx, pp, { operatorId: fx.boothOpId });
  });
  assertRefusedBy(refused, 'only an ADMIN takes a pass payment');
});

test('a payment is for exactly one ticket or one pass period, and a pass payment has no booth', async () => {
  const both = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    const id = await passPayment(tx, fx, pp, { method: 'ONLINE', status: 'ABANDONED' });
    const t = await rawInsertTicket(tx, fx);
    await tx.$executeRawUnsafe(`UPDATE payment SET ticket_id = $2::uuid WHERE id = $1::uuid`, id, t.id);
  });
  assert.ok(both !== null && (both.includes('payment_one_subject_check') || both.includes('ticket_id cannot change')), both ?? '');
  const gate = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    await passPayment(tx, fx, pp, { gateId: fx.boothGateId });
  });
  assertRefusedBy(gate, 'payment_gate_iff_ticket_check');
});

// ------------------------------------------------------------- PAID and dates

test('P13 a period becomes PAID only through a SUCCESS payment of its own (pass_period_guard)', async () => {
  // A PENDING payment of its own.
  const pending = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp, { method: 'ONLINE' }));
  });
  assertRefusedBy(pending, 'is not a SUCCESS payment of this period');
  // Another pass's SUCCESS payment.
  const other = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const cc = await customerCategory(tx, fx);
    const a = await period(tx, fx, await pass(tx, fx, cc, 'AAA 1'), 1);
    const b = await period(tx, fx, await pass(tx, fx, cc, 'BBB 2'), 1);
    await markPaid(tx, a, await passPayment(tx, fx, b));
  });
  assert.ok(other !== null && /is not a SUCCESS payment of this period|pass_period_paid_payment_id_id_fkey/.test(other), other ?? '');
});

test('P14 the Lagos date: 23:30 UTC is already the next day in Lagos; lagos_today() is that of now()', async () => {
  const r = await one<{ late: string; early: string; same: boolean }>(
    prisma,
    `SELECT lagos_date('2026-12-09 23:30:00+00')::text AS late, lagos_date('2026-12-09 22:59:59+00')::text AS early,
            lagos_today() = lagos_date(now()) AS same`,
  );
  assert.deepEqual(r, { late: '2026-12-10', early: '2026-12-09', same: true });
});

test('P14 a first period starts on the Lagos day it is paid, whatever dates the update sends (set by the database)', async () => {
  await inRollback(async (tx, fx) => {
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1, { months: 3 });
    const paid = await markPaid(tx, pp, await passPayment(tx, fx, pp), { start: '2020-01-01', end: '2030-01-01' });
    const day = await today(tx);
    assert.deepEqual(paid, { start: day, end: await periodEnd(tx, day, 3) });
  });
});

test('P15 an early renewal starts the day after the current end (condition 2)', async () => {
  await inRollback(async (tx, fx) => {
    const day = await today(tx);
    const end = await addDays(tx, day, 10);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await period(tx, fx, p, 1, { imported: { start: await addDays(tx, day, -20), end } });
    const pp = await period(tx, fx, p, 2);
    const paid = await markPaid(tx, pp, await passPayment(tx, fx, pp));
    assert.equal(paid.start, await addDays(tx, end, 1));
  });
});

test('P16 a late renewal starts the day it is paid, not the day after the old end (condition 2)', async () => {
  await inRollback(async (tx, fx) => {
    const day = await today(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await period(tx, fx, p, 1, { imported: { start: await addDays(tx, day, -40), end: await addDays(tx, day, -7) } });
    const pp = await period(tx, fx, p, 2);
    const paid = await markPaid(tx, pp, await passPayment(tx, fx, pp));
    assert.equal(paid.start, day);
  });
});

test('condition 2: a chain of two advance renewals: each starts the day after the LATEST end', async () => {
  await inRollback(async (tx, fx) => {
    const day = await today(tx);
    const end1 = await addDays(tx, day, 5);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await period(tx, fx, p, 1, { imported: { start: await addDays(tx, day, -25), end: end1 } });
    const r2 = await period(tx, fx, p, 2, { months: 1 });
    const paid2 = await markPaid(tx, r2, await passPayment(tx, fx, r2));
    assert.equal(paid2.start, await addDays(tx, end1, 1));
    assert.equal(paid2.end, await periodEnd(tx, paid2.start, 1));
    const r3 = await period(tx, fx, p, 3, { months: 3 });
    const paid3 = await markPaid(tx, r3, await passPayment(tx, fx, r3));
    assert.equal(paid3.start, await addDays(tx, paid2.end, 1), 'the second advance renewal starts after the FIRST renewal, not after period 1');
    assert.equal(paid3.end, await periodEnd(tx, paid3.start, 3));
  });
});

test('P17 calendar-month ends, the month-end examples confirmed by the review room', async () => {
  const cases: Array<[string, number, string]> = [
    ['2027-01-14', 1, '2027-02-13'],
    ['2027-01-31', 1, '2027-02-28'],
    ['2027-01-30', 1, '2027-02-28'],
    ['2028-01-29', 1, '2028-02-28'],
    ['2028-01-31', 1, '2028-02-29'],
    ['2027-03-31', 1, '2027-04-30'],
    ['2027-01-01', 12, '2027-12-31'],
    ['2026-12-09', 3, '2027-03-08'],
    ['2027-08-31', 6, '2028-02-29'],
  ];
  for (const [start, months, end] of cases) {
    assert.equal(await periodEnd(prisma as unknown as Tx, start, months), end, `${start} + ${months} month(s)`);
  }
});

test('P17 a PAID period\'s end is always pass_period_end(start, months) (pass_period_paid_end_check)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp));
    await tx.$executeRawUnsafe(`ALTER TABLE pass_period DISABLE TRIGGER pass_period_guard`);
    await tx.$executeRawUnsafe(`UPDATE pass_period SET end_date = end_date + 1 WHERE id = $1::uuid`, pp);
  });
  assertRefusedBy(refused, 'pass_period_paid_end_check');
});

test('P18 periods of a pass never overlap (pass_period_insert_guard)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await period(tx, fx, p, 1, { imported: { start: '2026-01-01', end: '2026-06-30' } });
    await period(tx, fx, p, 2, { imported: { start: '2026-06-30', end: '2026-12-31' } });
  });
  assertRefusedBy(refused, 'overlaps another period');
});

test('a period starts UNPAID with a duration its category allows, one waiting at a time, the next seq', async () => {
  const cases: Array<[string, (tx: Tx, fx: Fixture, p: string) => Promise<unknown>]> = [
    ['not a duration this customer category allows', (tx, fx, p) => period(tx, fx, p, 1, { months: 2 })],
    ['seq must be 1', (tx, fx, p) => period(tx, fx, p, 2)],
    [
      'pass_period_one_unpaid',
      async (tx, fx, p) => {
        await period(tx, fx, p, 1);
        await period(tx, fx, p, 2);
      },
    ],
  ];
  for (const [name, fn] of cases) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await fn(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)));
    });
    if (name === 'pass_period_one_unpaid') assertUniqueRefused(refused, 'pass_id');
    else assertRefusedBy(refused, name);
  }
});

test('a paid period never changes', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const pp = await period(tx, fx, await pass(tx, fx, await customerCategory(tx, fx)), 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp));
    await tx.$executeRawUnsafe(`UPDATE pass_period SET start_date = start_date + 1, end_date = end_date + 1 WHERE id = $1::uuid`, pp);
  });
  assertRefusedBy(refused, 'a paid or imported pass period never changes');
});

// ---------------------------------------------------------------------- QR

test('P19 no QR until paid: a token for an unpaid pass is refused (pass_token_insert_guard)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await period(tx, fx, p, 1);
    await tx.$executeRawUnsafe(`INSERT INTO pass_token (id, pass_id, site_id, token, reason) VALUES (gen_random_uuid(), $1::uuid, (SELECT site_id FROM pass WHERE id = $1::uuid), $2, 'FIRST_PAYMENT')`, p, fakeToken());
  });
  assertRefusedBy(refused, 'no QR until the pass is paid');
});

test('P21 one live QR per pass (pass_token_one_live), and a token never changes', async () => {
  const two = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp));
    for (let i = 0; i < 2; i++) {
      await tx.$executeRawUnsafe(`INSERT INTO pass_token (id, pass_id, site_id, token, reason) VALUES (gen_random_uuid(), $1::uuid, (SELECT site_id FROM pass WHERE id = $1::uuid), $2, 'FIRST_PAYMENT')`, p, fakeToken());
    }
  });
  assertUniqueRefused(two, 'pass_id');
  const changed = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp));
    await tx.$executeRawUnsafe(`INSERT INTO pass_token (id, pass_id, site_id, token, reason) VALUES (gen_random_uuid(), $1::uuid, (SELECT site_id FROM pass WHERE id = $1::uuid), $2, 'FIRST_PAYMENT')`, p, fakeToken());
    await tx.$executeRawUnsafe(`UPDATE pass_token SET token = $2 WHERE pass_id = $1::uuid`, p, fakeToken());
  });
  assertRefusedBy(changed, 'a pass token never changes');
});

// ------------------------------------------------------------------ cancel

test('condition 3: cancel is refused with a SUCCESS or PENDING payment, allowed with ABANDONED or FAILED', async () => {
  for (const [method, status] of [['CASH', 'SUCCESS'], ['ONLINE', 'PENDING']] as const) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx, await customerCategory(tx, fx));
      const pp = await period(tx, fx, p, 1);
      await passPayment(tx, fx, pp, { method, status });
      await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
    });
    assertRefusedBy(refused, 'the pass has a successful or pending payment');
  }
  for (const status of ['ABANDONED', 'FAILED']) {
    await inRollback(async (tx, fx) => {
      const p = await pass(tx, fx, await customerCategory(tx, fx));
      const pp = await period(tx, fx, p, 1);
      await passPayment(tx, fx, pp, { method: 'ONLINE', status });
      await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
    });
  }
});

test('condition 3: a paid pass cannot be cancelled, and a cancelled pass stays cancelled', async () => {
  const paid = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    await markPaid(tx, pp, await passPayment(tx, fx, pp));
    await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
  });
  assertRefusedBy(paid, 'the pass has a paid or imported period');
  const undo = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
    await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL WHERE id = $1::uuid`, p);
  });
  assertRefusedBy(undo, 'a cancelled pass stays cancelled');
});

test('condition 3: a cancelled pass is never PAID, even when its ended payment later succeeds (pass_period_guard)', async () => {
  const refused = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, await customerCategory(tx, fx));
    const pp = await period(tx, fx, p, 1);
    const pay = await passPayment(tx, fx, pp, { method: 'ONLINE', status: 'ABANDONED' });
    await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
    // PASS-2: an online pass payment is confirmed only with Monnify's answer stored (payment_pass_online_guard).
    await tx.$executeRawUnsafe(`UPDATE payment SET status = 'SUCCESS', method = 'CARD', paid_at = now(), gateway_event = '{}' WHERE id = $1::uuid`, pay);
    await markPaid(tx, pp, pay);
  });
  assertRefusedBy(refused, 'the pass is cancelled');
});

test('a cancelled pass takes no new payment and no new period', async () => {
  for (const [name, fn] of [
    ['pass payment refused: the pass is cancelled', (tx: Tx, fx: Fixture, _p: string, pp: string) => passPayment(tx, fx, pp)],
    ['pass period refused: the pass is cancelled', (tx: Tx, fx: Fixture, p: string) => period(tx, fx, p, 2)],
  ] as const) {
    const refused = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx, await customerCategory(tx, fx));
      const pp = await period(tx, fx, p, 1);
      await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
      await fn(tx, fx, p, pp);
    });
    assertRefusedBy(refused, name);
  }
});
