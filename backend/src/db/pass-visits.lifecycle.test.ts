import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { assertRefusedBy, attemptInRollback, buildFixture, fakeToken, rawInsertTicket, requireDatabase, type Fixture } from '../test-support/db';

/**
 * PASS-3: the database's own gate rules (0010_pass_gates), in RAW SQL so
 * nothing in the app stands between the row and the rule. Every test runs in
 * a transaction that is rolled back. Fail-when-removed: .evidence/PASS-3.txt.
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
  return (await tx.$queryRawUnsafe<T[]>(sql, ...args))[0];
}

/** A pass with IMPORTED periods (day offsets from today, Lagos) and a live IMPORT token. */
async function pass(tx: Tx, fx: Fixture, periods: Array<[number, number]> = [[-5, 20]], token = fakeToken()) {
  const cc = await one<{ id: string }>(
    tx,
    `INSERT INTO customer_category (id, site_id, code, name, allowed_months, receipt_required, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2, 'Test', '{1}', false, now()) RETURNING id::text`,
    fx.siteId,
    `CC_${randomBytes(4).toString('hex').toUpperCase()}`,
  );
  const plate = `V${randomBytes(3).toString('hex').toUpperCase()}`;
  const p = await one<{ id: string }>(
    tx,
    `INSERT INTO pass (id, site_id, holder_name, phone, email, plate, plate_norm, vehicle_category_id, customer_category_id, created_by, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, 'Ada Obi', '+2348012345678', 'ada@example.com', $2, $2, $3::uuid, $4::uuid, $5::uuid, now())
     RETURNING id::text`,
    fx.siteId,
    plate,
    fx.categoryId,
    cc.id,
    fx.adminId,
  );
  let seq = 0;
  for (const [s, e] of periods) {
    seq += 1;
    await tx.$executeRawUnsafe(
      `INSERT INTO pass_period (id, pass_id, site_id, seq, months, amount_kobo, status, start_date, end_date, import_batch_id, created_by, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::int, 1, 100000, 'IMPORTED', lagos_today() + $4::int, lagos_today() + $5::int,
               gen_random_uuid(), $6::uuid, now())`,
      p.id,
      fx.siteId,
      seq,
      s,
      e,
      fx.adminId,
    );
  }
  if (periods.length) {
    await tx.$executeRawUnsafe(
      `INSERT INTO pass_token (id, pass_id, site_id, token, reason) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, 'IMPORT')`,
      p.id,
      fx.siteId,
      token,
    );
  }
  return p.id;
}

const ENTRY_COLS = `id, site_id, pass_id, entered_at, entry_gate_id, entry_operator_id, entry_device_ref`;
async function entryRow(tx: Tx, fx: Fixture, passId: string, at = 'now()') {
  return one<{ id: string }>(
    tx,
    `INSERT INTO pass_visit (${ENTRY_COLS}) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, ${at}, $3::uuid, $4::uuid, 'dev') RETURNING id::text`,
    fx.siteId,
    passId,
    fx.entryGateId,
    fx.entryOpId,
  );
}

test('one open visit per pass (pass_visit_one_open): a second entry row is refused while the first is open', async () => {
  const msg = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx);
    await entryRow(tx, fx, p);
    await entryRow(tx, fx, p);
  });
  assert.ok(msg && msg.includes('23505') && msg.includes('Key (pass_id)='), `expected the open-visit unique index, got: ${msg}`);
});

test('an entry row is refused for an expired, never-valid or cancelled pass (pass_visit_insert_guard)', async () => {
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await entryRow(tx, fx, await pass(tx, fx, [[-40, -1]]));
    }),
    'the pass is not valid today',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await entryRow(tx, fx, await pass(tx, fx, [[3, 30]]));
    }),
    'the pass is not valid today',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx);
      await tx.$executeRawUnsafe(`ALTER TABLE pass DISABLE TRIGGER pass_guard`);
      await tx.$executeRawUnsafe(`UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'x' WHERE id = $1::uuid`, p, fx.adminId);
      await tx.$executeRawUnsafe(`ALTER TABLE pass ENABLE TRIGGER pass_guard`);
      await entryRow(tx, fx, p);
    }),
    'the pass is cancelled',
  );
});

test('a device never supplies a time: an entry or exit time other than now() is refused', async () => {
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await entryRow(tx, fx, await pass(tx, fx), `now() - interval '1 hour'`);
    }),
    'entered_at must be the database time',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const v = await entryRow(tx, fx, await pass(tx, fx));
      await tx.$executeRawUnsafe(
        `UPDATE pass_visit SET exited_at = now() + interval '1 minute', exit_gate_id = $2::uuid, exit_operator_id = $3::uuid, exit_device_ref = 'd' WHERE id = $1::uuid`,
        v.id,
        fx.exitGateId,
        fx.exitOpId,
      );
    }),
    'changes only by closing, at the database time',
  );
});

test('only the close changes a visit, once; nothing is deleted (pass_visit_guard, pass_visit_no_delete)', async () => {
  const close = (tx: Tx, fx: Fixture, id: string) =>
    tx.$executeRawUnsafe(
      `UPDATE pass_visit SET exited_at = now(), exit_gate_id = $2::uuid, exit_operator_id = $3::uuid, exit_device_ref = 'd' WHERE id = $1::uuid`,
      id,
      fx.exitGateId,
      fx.exitOpId,
    );
  assert.equal(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      await close(tx, fx, (await entryRow(tx, fx, await pass(tx, fx))).id);
    }),
    null,
    'a plain close was refused',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const v = await entryRow(tx, fx, await pass(tx, fx));
      await close(tx, fx, v.id);
      await tx.$executeRawUnsafe(`UPDATE pass_visit SET close_reason = NULL WHERE id = $1::uuid`, v.id);
    }),
    'a closed pass visit never changes',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const v = await entryRow(tx, fx, await pass(tx, fx));
      await tx.$executeRawUnsafe(`UPDATE pass_visit SET entry_device_ref = 'other' WHERE id = $1::uuid`, v.id);
    }),
    "a pass visit's entry never changes",
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const v = await entryRow(tx, fx, await pass(tx, fx));
      await tx.$executeRawUnsafe(`DELETE FROM pass_visit WHERE id = $1::uuid`, v.id);
    }),
    'never change or go',
  );
});

test('a closed row is closed at a gate OR by an admin with a reason, never both; an admin never inserts one', async () => {
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const v = await entryRow(tx, fx, await pass(tx, fx));
      await tx.$executeRawUnsafe(`UPDATE pass_visit SET exited_at = now(), closed_by_admin_id = $2::uuid WHERE id = $1::uuid`, v.id, fx.adminId);
    }),
    'pass_visit_exit_fields_check',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx);
      await tx.$executeRawUnsafe(
        `INSERT INTO pass_visit (id, site_id, pass_id, exited_at, closed_by_admin_id, close_reason, unmatched_exit, exit_gate_id, exit_operator_id, exit_device_ref)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, now(), $3::uuid, 'x', 'NO_OPEN_ENTRY', $4::uuid, $3::uuid, 'd')`,
        fx.siteId,
        p,
        fx.adminId,
        fx.exitGateId,
      );
    }),
    'an admin closes an open visit, never inserts one',
  );
});

test('pass_valid_on: the end date inclusive, the Lagos midnight boundary, PAID or IMPORTED only', async () => {
  const msg = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx, [[-5, 0]]);
    const r = await one<Record<string, boolean>>(
      tx,
      `SELECT pass_valid_on($1::uuid, lagos_today()) AS last_day,
              pass_valid_on($1::uuid, lagos_today() + 1) AS day_after,
              pass_valid_on($1::uuid, lagos_today() - 5) AS first_day,
              pass_valid_on($1::uuid, lagos_today() - 6) AS day_before`,
      p,
    );
    assert.deepEqual(r, { last_day: true, day_after: false, first_day: true, day_before: false });
    // 22:59:59 UTC is 23:59:59 in Lagos (UTC+1): still the last day. 23:00:00 UTC is the next Lagos day.
    const end = (await one<{ d: string }>(tx, `SELECT end_date::text AS d FROM pass_period WHERE pass_id = $1::uuid`, p)).d;
    const m = await one<Record<string, boolean>>(
      tx,
      `SELECT pass_valid_on($1::uuid, lagos_date(($2::date)::timestamp AT TIME ZONE 'UTC' + interval '22 hours 59 minutes 59 seconds')) AS before_midnight,
              pass_valid_on($1::uuid, lagos_date(($2::date)::timestamp AT TIME ZONE 'UTC' + interval '23 hours')) AS after_midnight`,
      p,
      end,
    );
    assert.deepEqual(m, { before_midnight: true, after_midnight: false });
    // An UNPAID period covering today does not count.
    const q = await pass(tx, fx, []);
    await tx.$executeRawUnsafe(
      `INSERT INTO pass_period (id, pass_id, site_id, seq, months, amount_kobo, status, created_by, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 1, 1, 100000, 'UNPAID', $3::uuid, now())`,
      q,
      fx.siteId,
      fx.adminId,
    );
    assert.equal((await one<{ v: boolean }>(tx, `SELECT pass_valid_on($1::uuid, lagos_today()) AS v`, q)).v, false);
  });
  assert.equal(msg, null, msg ?? '');
});

test('a token is never in both tables (token_unique_across_tables), whichever comes first', async () => {
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const token = fakeToken();
      await rawInsertTicket(tx, fx, { token });
      await pass(tx, fx, [[-1, 5]], token);
    }),
    'already a ticket token',
  );
  assertRefusedBy(
    await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const token = fakeToken();
      await pass(tx, fx, [[-1, 5]], token);
      await rawInsertTicket(tx, fx, { token });
    }),
    'already a pass token',
  );
});

test('scan_event: a pass result names its pass and no ticket; a ticket result names no pass; ENTRY records only entry results', async () => {
  const record = (tx: Tx, fx: Fixture, o: { kind: string; result: string; ticket?: string | null; pass?: string | null; gate?: string }) =>
    tx.$executeRawUnsafe(
      `INSERT INTO scan_event (id, site_id, ticket_id, pass_id, kind, result, gate_id, operator_id, device_ref)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4::scan_kind, $5::scan_result, $6::uuid, $7::uuid, 'd')`,
      fx.siteId,
      o.ticket ?? null,
      o.pass ?? null,
      o.kind,
      o.result,
      o.gate ?? fx.entryGateId,
      fx.entryOpId,
    );
  const ok = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const p = await pass(tx, fx);
    const tk = await rawInsertTicket(tx, fx);
    await record(tx, fx, { kind: 'ENTRY', result: 'PASS_IN', pass: p });
    await record(tx, fx, { kind: 'ENTRY', result: 'NOT_A_PASS', ticket: tk.id });
    await record(tx, fx, { kind: 'EXIT', result: 'PASS_NEEDS_NEW_APP', pass: p });
    await record(tx, fx, { kind: 'CHECK', result: 'PASS_OK', pass: p });
    await record(tx, fx, { kind: 'ENTRY', result: 'NOT_FOUND' });
  });
  assert.equal(ok, null, ok ?? '');
  const refused: Array<[string, Parameters<typeof record>[2] | ((p: string, tk: string) => Parameters<typeof record>[2])]> = [
    ['scan_event_pass_by_result_check', (_p) => ({ kind: 'ENTRY', result: 'PASS_IN' })],
    ['scan_event_ticket_by_result_check', (p, tk) => ({ kind: 'CHECK', result: 'PASS_OK', pass: p, ticket: tk })],
    ['scan_event_pass_by_result_check', (p, tk) => ({ kind: 'EXIT', result: 'VALID', ticket: tk, pass: p })],
    ['scan_event_result_by_kind_check', (p) => ({ kind: 'ENTRY', result: 'PASS_OUT', pass: p })],
    ['scan_event_result_by_kind_check', (_p, tk) => ({ kind: 'ENTRY', result: 'VALID', ticket: tk })],
    ['scan_event_result_by_kind_check', (p) => ({ kind: 'CHECK', result: 'PASS_IN', pass: p })],
    ['scan_event_result_by_kind_check', (_p, tk) => ({ kind: 'EXIT', result: 'ACTIVE', ticket: tk })],
  ];
  for (const [name, make] of refused) {
    const msg = await attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const p = await pass(tx, fx);
      const tk = await rawInsertTicket(tx, fx);
      await record(tx, fx, typeof make === 'function' ? make(p, tk.id) : make);
    });
    assertRefusedBy(msg, name);
  }
});
