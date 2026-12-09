import { randomBytes, randomInt } from 'node:crypto';
import { call, type TestApp } from './app';
import { DEVICE } from './scans';
import { as, ensureCategory, newKey } from './tickets';
import { newToken } from '../tickets/ticket-codes';

/**
 * PASS-3: passes for the gate tests.
 *
 *   paidPass      through the real portal API (create, then the admin's cash):
 *                 one PAID period starting today, a FIRST_PAYMENT token
 *   importedPass  IMPORTED periods with any dates (what PASS-IMPORT will write),
 *                 for expired, gap and future cases; an IMPORT token
 *
 * The token is returned to the test only, never printed.
 */

export interface GatePass {
  passId: string;
  token: string;
  plate: string;
  holderName: string;
  phone: string;
  email: string;
}

let seq = 0;
const uniquePlate = () => `G${randomBytes(3).toString('hex').toUpperCase()} ${++seq}`;

async function customerCategory(t: TestApp): Promise<string> {
  const code = 'GATE_TEST';
  const rows = await t.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO customer_category (id, site_id, code, name, allowed_months, receipt_required, updated_at)
     VALUES (gen_random_uuid(), $1::uuid, $2, 'Regular user', '{1,3,6,12}', false, now())
     ON CONFLICT (site_id, code) DO UPDATE SET code = EXCLUDED.code
     RETURNING id::text AS id`,
    t.siteId,
    code,
  );
  return rows[0].id;
}

export async function paidPass(t: TestApp, holderName = 'Ngozi Adeyemi'): Promise<GatePass> {
  const vc = await ensureCategory(t);
  const cc = await customerCategory(t);
  const plate = uniquePlate();
  const phone = `+234803${String(randomInt(10_000_000)).padStart(7, '0')}`;
  const email = `gate.${randomBytes(4).toString('hex')}@example.com`;
  const created = await as(t, t.users.admin.id, 'POST', '/admin/passes', {
    holderName,
    phone,
    email,
    plate,
    vehicleCategoryId: vc.id,
    customerCategoryId: cc,
    months: 1,
    amountKobo: 1_500_000,
  });
  if (created.status !== 201) throw new Error(`paidPass create: ${created.status} ${JSON.stringify(created.body)}`);
  const paid = await as(t, t.users.admin.id, 'POST', `/admin/passes/${created.body.id}/periods/${created.body.awaitingPayment.periodId}/cash`, {
    idempotencyKey: newKey(),
  });
  if (paid.status !== 201) throw new Error(`paidPass cash: ${paid.status} ${JSON.stringify(paid.body)}`);
  const [tok] = await t.prisma.$queryRawUnsafe<Array<{ token: string }>>(
    `SELECT token FROM pass_token WHERE pass_id = $1::uuid AND revoked_at IS NULL`,
    created.body.id,
  );
  return { passId: created.body.id, token: tok.token, plate, holderName, phone: created.body.phone, email: created.body.email };
}

/** A pass with IMPORTED periods on these Lagos dates (YYYY-MM-DD, or a day offset from today). */
export async function importedPass(t: TestApp, periods: Array<{ start: string | number; end: string | number }>): Promise<GatePass> {
  const vc = await ensureCategory(t);
  const cc = await customerCategory(t);
  const plate = uniquePlate();
  return t.prisma.$transaction(async (tx) => {
    const [p] = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `INSERT INTO pass (id, site_id, holder_name, phone, email, plate, plate_norm, vehicle_category_id, customer_category_id, created_by, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, 'Imported Holder', '+2348000000000', 'imported@example.com', $2, $3, $4::uuid, $5::uuid, $6::uuid, now())
       RETURNING id::text AS id`,
      t.siteId,
      plate,
      plate.replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
      vc.id,
      cc,
      t.users.admin.id,
    );
    const day = (v: string | number) => (typeof v === 'number' ? `(lagos_today() + ${v})` : `'${v}'::date`);
    let n = 0;
    for (const period of periods) {
      n += 1;
      await tx.$executeRawUnsafe(
        `INSERT INTO pass_period (id, pass_id, site_id, seq, months, amount_kobo, status, start_date, end_date, import_batch_id, created_by, updated_at)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::int, 1, 1000000, 'IMPORTED', ${day(period.start)}, ${day(period.end)},
                 gen_random_uuid(), $4::uuid, now())`,
        p.id,
        t.siteId,
        n,
        t.users.admin.id,
      );
    }
    const token = newToken();
    await tx.$executeRawUnsafe(
      `INSERT INTO pass_token (id, pass_id, site_id, token, reason) VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, 'IMPORT')`,
      p.id,
      t.siteId,
      token,
    );
    return { passId: p.id, token, plate, holderName: 'Imported Holder', phone: '+2348000000000', email: 'imported@example.com' };
  });
}

/** POST /scans/entry, /scans/exit or /scans/check as this user, with a device header. */
export async function gate(t: TestApp, route: 'entry' | 'exit' | 'check', userId: string, token: string, device = DEVICE) {
  return call(t, 'POST', `/scans/${route}`, {
    token: await t.accessToken(userId),
    body: { token },
    headers: { 'x-device-id': device },
  });
}

/** Runs SQL with one trigger of a table off, in a transaction (other sessions wait; the trigger is back on at commit). */
export async function withTriggerOff(t: TestApp, table: string, trigger: string, sql: string, ...args: unknown[]) {
  await t.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    await tx.$executeRawUnsafe(sql, ...args);
    await tx.$executeRawUnsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
  });
}

export async function visits(t: TestApp, passId: string) {
  return t.prisma.passVisit.findMany({ where: { passId }, orderBy: { createdAt: 'asc' } });
}
