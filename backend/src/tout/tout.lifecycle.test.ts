import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { bootTestApp, call, type TestApp, type TestUser } from '../test-support/app';
import { as, makeTicket, newKey } from '../test-support/tickets';
import { addBoothOperator } from '../test-support/payments';
import { paidPass } from '../test-support/passes';
import { cashAt } from '../test-support/tout';

/**
 * TOUT-1: "Cash (Tout)" (.evidence/TOUT-1-plan.md, approved 2026-12-15 with the owner's answers
 * and additions A-C). TOUT-3 (owner's decision 2026-12-16): the slots are one pool, used oldest
 * first, and pass cash is never counted; T1, T1c, T1b, T2, T7, T13 and T11 assert that rule now. Real Postgres and Redis. Each test names the plan rule it proves (T1 ...);
 * the fail-when-removed runs are in .evidence/TOUT-1.txt. Tests run in order on one site: the
 * empty state first, then batches.
 */

let t: TestApp;
const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

before(async () => {
  t = await bootTestApp({ captureLogs: true });
});
after(async () => {
  await t?.close();
});

async function cash(user: TestUser, ticketId: string) {
  return as(t, user.id, 'POST', '/payments/cash', { ticketId, idempotencyKey: newKey() });
}

async function startBatch(size?: number, key = newKey()) {
  const res = await admin('POST', '/admin/tout/batches', size === undefined ? { idempotencyKey: key } : { size, idempotencyKey: key });
  assert.ok(res.status === 201 || res.status === 200, JSON.stringify(res.body));
  return res;
}

async function batch(seq: number) {
  const res = await admin('GET', '/admin/tout/batches');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const b = res.body.batches.find((x: { seq: number }) => x.seq === seq);
  assert.ok(b, `batch ${seq}`);
  return b;
}

async function sqlError(fn: () => Promise<unknown>) {
  try {
    await fn();
    return 'NO ERROR';
  } catch (e) {
    const m = String((e as Error).message).match(/violates check constraint \\"[^"\\]+\\"|violates check constraint "[^"]+"|tout_batch: [^"\n`]*|duplicate key value[^\n]*/);
    return m ? m[0] : String((e as Error).message).slice(-160);
  }
}

// ------------------------------------------------------------------ C: the empty state

test('T14 (C) before the first batch: the page and every GET answer cleanly, "No batch recorded yet"', async () => {
  for (const path of ['/admin/tout', '/admin/tout/batches', '/admin/tout/days', '/admin/tout/months']) {
    const res = await admin('GET', path);
    console.log(`  GET ${path} -> ${res.status} ${JSON.stringify(res.body).slice(0, 150)}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.message, 'No batch recorded yet');
  }
  const o = await admin('GET', '/admin/tout');
  assert.deepEqual(o.body.settings, { batchSize: 50, warnLeft: 10 });
  assert.equal(o.body.current, null);
  assert.equal(o.body.warning, null);
  // TOUT-2: the day-wise cash is shown before the first batch: 31 days, every Tout field null.
  const d = await admin('GET', '/admin/tout/days');
  assert.equal(d.body.days.length, 31);
  assert.ok(d.body.days.every((x: Record<string, unknown>) => ['carriedIn', 'received', 'used', 'usedKobo', 'carriedOver'].every((k) => x[k] === null)));
  // Cash taken before the first batch is not counted: counting starts at the first batch.
  const tk = await makeTicket(t);
  assert.equal((await cash(t.users.booth, tk.id)).status, 201);
  assert.equal((await admin('GET', '/admin/tout')).body.message, 'No batch recorded yet');
  // The settings and a handed-over call on a batch that does not exist answer plainly too.
  assert.equal((await admin('POST', '/admin/tout/batches/1/handed-over')).status, 404);
});

// ------------------------------------------------------------------ T10: ADMIN only

test('T10 only an ADMIN: entry, booth and exit operators get 403 on all 10 routes; no token: 401', async () => {
  const routes: Array<[string, string, unknown?]> = [
    ['GET', '/admin/tout'], ['GET', '/admin/tout/days'], ['GET', '/admin/tout/day'], ['GET', '/admin/tout/months'], ['GET', '/admin/tout/batches'],
    ['PATCH', '/admin/tout/settings', { warnLeft: 5 }], ['POST', '/admin/tout/batches', { idempotencyKey: newKey() }],
    ['PATCH', '/admin/tout/batches/1', { size: 40 }], ['POST', '/admin/tout/batches/1/handed-over'],
    ['POST', '/admin/tout/batches/1/handed-over/undo', { reason: 'mistake' }],
  ];
  const seen: string[] = [];
  for (const user of [t.users.entry, t.users.booth, t.users.exit]) {
    for (const [method, path, body] of routes) {
      const res = await as(t, user.id, method, path, body);
      assert.equal(res.status, 403, `${user.role} ${method} ${path}: ${res.status}`);
    }
    seen.push(`${user.role} 403 x ${routes.length}`);
  }
  for (const [method, path, body] of routes) assert.equal((await call(t, method, path, body === undefined ? {} : { body })).status, 401);
  console.log(`  ${seen.join(', ')}; no token: 401 x ${routes.length}`);
  assert.equal(await t.prisma.toutBatch.count({ where: { siteId: t.siteId } }), 0);
});

// ------------------------------------------------------------------ T1: exact under concurrency

// TOUT-3: each counted cash payment in exactly one box. The counted payments (ticket cash from the
// first batch's moment), checked independently of the service: their number equals the boxes the
// batches show filled plus the payments shown over; no batch holds more than its size.
async function poolCheck() {
  const [{ k }] = await t.prisma.$queryRawUnsafe<Array<{ k: bigint }>>(
    `SELECT count(*) AS k FROM payment WHERE site_id = $1::uuid AND method = 'CASH' AND status = 'SUCCESS' AND ticket_id IS NOT NULL
        AND paid_at >= (SELECT min(started_at) FROM tout_batch WHERE site_id = $1::uuid)`,
    t.siteId,
  );
  const bs = (await admin('GET', '/admin/tout/batches')).body.batches as Array<{ size: number; used: number }>;
  const o = (await admin('GET', '/admin/tout')).body;
  const filled = bs.reduce((x, y) => x + y.used, 0);
  const over = Math.max(0, -o.balance.left);
  return { counted: Number(k), filled, over, inBoxesOrOver: filled + over, overfull: bs.filter((x) => x.used > x.size).length };
}

test('T1 deterministic, oldest first: batch A (50), 25 cash payments (two booths), batch B (50), 25 more: A holds all 50, B none, each payment in one box', async () => {
  const booth2 = await addBoothOperator(t, `booth.two.${randomBytes(3).toString('hex')}`);
  const before = await t.prisma.payment.count({ where: { siteId: t.siteId, method: 'CASH' } });
  const a = await startBatch(50);
  assert.equal(a.status, 201);
  const tickets = await Promise.all(Array.from({ length: 50 }, () => makeTicket(t)));
  const pay = (i: number) => cash(i % 2 === 0 ? t.users.booth : booth2, tickets[i].id);
  const first = await Promise.all(tickets.slice(0, 25).map((_, i) => pay(i)));
  const b = await startBatch(50);
  assert.equal(b.status, 201);
  const second = await Promise.all(tickets.slice(25).map((_, i) => pay(25 + i)));
  const all = [...first, ...second];
  assert.ok(all.every((r) => r.status === 201), all.map((r) => r.status).join(','));
  const made = (await t.prisma.payment.count({ where: { siteId: t.siteId, method: 'CASH' } })) - before;
  const A = await batch(a.body.seq);
  const B = await batch(b.body.seq);
  const pc = await poolCheck();
  console.log(`  cash payments made: ${made}; batch ${A.seq} (A) filled ${A.used} of ${A.size}, batch ${B.seq} (B) filled ${B.used}; pool: ${JSON.stringify(pc)}`);
  assert.equal(made, 50);
  assert.equal(A.used, 50, 'the older batch fills first, also with payments taken after B was recorded');
  assert.equal(B.used, 0);
  assert.equal(pc.counted, pc.inBoxesOrOver);
  assert.equal(pc.overfull, 0);
});

test('T1c concurrent: a batch recorded while cash payments from two booths are in flight; every payment in exactly one box, oldest first', async () => {
  const booth2 = await addBoothOperator(t, `booth.three.${randomBytes(3).toString('hex')}`);
  const before = await t.prisma.payment.count({ where: { siteId: t.siteId, method: 'CASH' } });
  const prev = (await admin('GET', '/admin/tout')).body.current;
  const prevUsed = prev.used as number;
  const pc0 = await poolCheck();
  const tickets = await Promise.all(Array.from({ length: 50 }, () => makeTicket(t)));
  const pay = (i: number) => cash(i % 2 === 0 ? t.users.booth : booth2, tickets[i].id);
  // Wave 1: 25 payments at once. When 5 of them have answered, the batch is recorded while the rest
  // of wave 1 and wave 2 (20) are in flight. Wave 3 (5) starts after the batch has answered.
  let answered = 0;
  let fiveDone!: () => void;
  const five = new Promise<void>((resolve) => { fiveDone = resolve; });
  const wave1 = tickets.slice(0, 25).map((_, i) => pay(i).then((r) => { if (++answered === 5) fiveDone(); return r; }));
  await five;
  const nb = startBatch(50);
  const wave2 = tickets.slice(25, 45).map((_, i) => pay(25 + i));
  const nbRes = await nb;
  assert.equal(nbRes.status, 201);
  const wave3 = tickets.slice(45).map((_, i) => pay(45 + i));
  const results = await Promise.all([...wave1, ...wave2, ...wave3]);
  assert.ok(results.every((r) => r.status === 201), results.map((r) => r.status).join(','));
  const made = (await t.prisma.payment.count({ where: { siteId: t.siteId, method: 'CASH' } })) - before;
  const old = await batch(prev.seq);
  const cur = await batch(nbRes.body.seq);
  const pc = await poolCheck();
  console.log(`  cash payments made: ${made}; batch ${old.seq} filled ${prevUsed} -> ${old.used} of ${old.size}, batch ${cur.seq} (recorded midway) filled ${cur.used}; pool before ${JSON.stringify(pc0)}, after ${JSON.stringify(pc)}`);
  assert.equal(made, 50);
  assert.equal(pc.counted - pc0.counted, 50);
  assert.equal(old.used, 50, 'the older batch had 50 free boxes: all 50 payments fill it, whatever their order around the new batch');
  assert.equal(cur.used, 0);
  assert.equal(pc.counted, pc.inBoxesOrOver);
  assert.equal(pc.overfull, 0);
});

test('T1b a payment at exactly a batch\'s start is counted (from the moment, half-open); the full batches stay full, each payment in one box', async () => {
  const [{ s }] = await t.prisma.$queryRawUnsafe<Array<{ s: string }>>(`SELECT started_at::text AS s FROM tout_batch WHERE site_id = $1::uuid AND seq = 2`, t.siteId);
  const used = (await admin('GET', '/admin/tout')).body.balance.used as number;
  await cashAt(t, s);
  const used2 = (await admin('GET', '/admin/tout')).body.balance.used as number;
  const one = (await batch(1)).used;
  const two = (await batch(2)).used;
  const pc = await poolCheck();
  console.log(`  paid_at = batch 2's start: slots used ${used} -> ${used2}; batch 1 ${one}/50, batch 2 ${two}/50; pool ${JSON.stringify(pc)}`);
  assert.equal(used2, used + 1);
  assert.deepEqual([one, two], [50, 50]);
  assert.equal(pc.counted, pc.inBoxesOrOver);
});

// ------------------------------------------------------------------ T2: only cash SUCCESS counts

test('T2 card payments in every status (PENDING, FAILED, ABANDONED, DUPLICATE, SUCCESS) are never counted', async () => {
  const used = async () => (await admin('GET', '/admin/tout')).body.balance.used as number;
  const before = await used();
  const insert = async (ticketId: string, fee: number, status: string, ticketPaid: boolean) => {
    await t.prisma.$executeRawUnsafe(
      `INSERT INTO payment (id, site_id, ticket_id, method, reference, idempotency_key, operator_id, gate_id, device_ref, amount_kobo, status, paid_at, paystack_event, provider, updated_at)
       VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 'CARD', $3, $4, $5::uuid, $6::uuid, 'test-booth-device', $7::int, $8::payment_status,
               CASE WHEN $8 = 'SUCCESS' THEN now() END, '{"reference":"x"}'::jsonb, 'PAYSTACK', now())`,
      t.siteId, ticketId, `QRP_${randomBytes(12).toString('hex')}`, randomUUID(), t.users.booth.id, t.boothGateId, fee, status,
    );
    void ticketPaid;
  };
  for (const status of ['PENDING', 'FAILED', 'ABANDONED', 'SUCCESS']) {
    const tk = await makeTicket(t);
    await insert(tk.id, tk.feeKobo, status, false);
    if (status === 'PENDING') await t.prisma.payment.updateMany({ where: { ticketId: tk.id, status: 'PENDING' }, data: { status: 'ABANDONED' } });
  }
  const paid = await makeTicket(t, { paid: 'CASH' }); // one cash: counts 1
  await insert(paid.id, paid.feeKobo, 'DUPLICATE', true);
  const afterCount = await used();
  console.log(`  slots used ${before} -> ${afterCount} (one cash payment among 5 card payments)`);
  assert.equal(afterCount, before + 1);
});

// ------------------------------------------------------------------ T5: the cap never blocks

test('T5 cap reached and passed: cash is still taken, the ticket is PAID; the page warns, never blocks', async () => {
  const o0 = (await admin('GET', '/admin/tout')).body;
  // Use up the running balance, then go 1 over.
  const need = o0.balance.left + 1;
  const tickets = await Promise.all(Array.from({ length: need }, () => makeTicket(t)));
  for (const tk of tickets) {
    const r = await cash(t.users.booth, tk.id);
    assert.equal(r.status, 201, JSON.stringify(r.body));
  }
  const last = await t.prisma.ticket.findUniqueOrThrow({ where: { id: tickets[tickets.length - 1].id }, select: { paymentStatus: true } });
  const o = (await admin('GET', '/admin/tout')).body;
  console.log(`  balance left ${o0.balance.left} -> ${o.balance.left}; last ticket ${last.paymentStatus}; warning: ${JSON.stringify(o.warning)}`);
  assert.equal(last.paymentStatus, 'PAID');
  assert.equal(o.balance.left, -1);
  assert.deepEqual(o.warning, { level: 'used-up', text: 'Slots used up: 1 over. Ask Tout for a new batch. Cash is still taken.' });
  // A new batch: the over-use carries as a negative balance (running balance).
  await startBatch(50);
  const o2 = (await admin('GET', '/admin/tout')).body;
  console.log(`  new batch of 50: balance left ${o2.balance.left}, current batch ${o2.current.seq}, warning ${JSON.stringify(o2.warning)}`);
  assert.equal(o2.balance.left, 49);
  assert.equal(o2.warning, null);
});

test('T5b the warning level: 10 left by default, editable; it is a banner only', async () => {
  const o = (await admin('GET', '/admin/tout')).body;
  const take = o.balance.left - 10;
  for (let i = 0; i < take; i++) assert.equal((await cash(t.users.booth, (await makeTicket(t)).id)).status, 201);
  const w = (await admin('GET', '/admin/tout')).body;
  console.log(`  left ${w.balance.left}: ${JSON.stringify(w.warning)}`);
  assert.deepEqual(w.warning, { level: 'low', text: 'Ask Tout for a new batch: 10 left.' });
  assert.equal((await admin('PATCH', '/admin/tout/settings', { warnLeft: 5 })).status, 200);
  assert.equal((await admin('GET', '/admin/tout')).body.warning, null);
  assert.equal((await admin('PATCH', '/admin/tout/settings', { warnLeft: 10 })).status, 200);
  assert.equal((await admin('PATCH', '/admin/tout/settings', { warnLeft: 1001 })).status, 400);
  assert.equal((await admin('PATCH', '/admin/tout/settings', { batchSize: 0 })).status, 400);
});

// ------------------------------------------------------------------ T7: pass cash

test('T7 pass cash is never counted (TOUT-3): the setting is refused; not even a batch with the old column set counts it; pass rows untouched', async () => {
  const o = (await admin('GET', '/admin/tout')).body;
  assert.equal(o.current.includePassCash, false);
  assert.equal('includePassCash' in o.settings, false);
  const snapshot = async () =>
    t.prisma.$queryRawUnsafe<Array<{ j: string }>>(
      `SELECT (SELECT json_agg(row_to_json(x) ORDER BY x.id)::text FROM pass x WHERE site_id = $1::uuid) ||
              (SELECT json_agg(row_to_json(y) ORDER BY y.id)::text FROM pass_period y WHERE site_id = $1::uuid) AS j`,
      t.siteId,
    );
  const refused = [];
  for (const v of [true, false]) {
    const r = await admin('PATCH', '/admin/tout/settings', { includePassCash: v, warnLeft: 10 });
    refused.push(`${v}: ${r.status} "${r.body.message}"`);
    assert.equal(r.status, 400);
  }
  const rowsBefore = await snapshot();
  const used0 = o.balance.used as number;
  await paidPass(t, 'Tout Pass One');
  // The newest batch with the old column set by SQL (as a TOUT-1 batch could have it): still not counted.
  await t.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
    await tx.$executeRawUnsafe(`UPDATE tout_batch SET include_pass_cash = true WHERE site_id = $1::uuid AND seq = $2::int`, t.siteId, o.current.seq);
  });
  await paidPass(t, 'Tout Pass Two');
  const o2 = (await admin('GET', '/admin/tout')).body;
  const rowsAfter = await snapshot();
  console.log(`  includePassCash ${refused.join('; ')}; slots used ${used0} -> ${o2.balance.used} after 2 pass cash payments (one in a batch with include_pass_cash = true)`);
  assert.equal(o2.balance.used, used0);
  assert.equal(o2.current.includePassCash, false);
  assert.notEqual(rowsAfter[0].j, rowsBefore[0].j, 'two passes were added');
  assert.equal((await t.prisma.toutBatch.count({ where: { siteId: t.siteId, includePassCash: true } })), 1);
  await t.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
    await tx.$executeRawUnsafe(`UPDATE tout_batch SET include_pass_cash = false WHERE site_id = $1::uuid`, t.siteId);
  });
});

// ------------------------------------------------------------------ T9: the guard

test('T9 the guard: number, start, starter, pass-cash rule and key never change; size only on the latest; no delete; one batch per key', async () => {
  const key = newKey();
  const a = await startBatch(30, key);
  const b = await startBatch(30, key);
  console.log(`  same key twice: ${a.status} then ${b.status}, seq ${a.body.seq} and ${b.body.seq}`);
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(a.body.seq, b.body.seq);
  const seq = a.body.seq as number;
  const id = (await t.prisma.toutBatch.findFirstOrThrow({ where: { siteId: t.siteId, seq: 1 } })).id;
  const cases: Array<[string, string]> = [
    ['seq', `UPDATE tout_batch SET seq = 99 WHERE id = '${id}'`],
    ['started_at', `UPDATE tout_batch SET started_at = started_at - interval '1 hour' WHERE id = '${id}'`],
    ['include_pass_cash', `UPDATE tout_batch SET include_pass_cash = NOT include_pass_cash WHERE id = '${id}'`],
    ['idempotency_key', `UPDATE tout_batch SET idempotency_key = 'other' WHERE id = '${id}'`],
    ['size of an older batch', `UPDATE tout_batch SET size = 7 WHERE id = '${id}'`],
    ['delete', `DELETE FROM tout_batch WHERE id = '${id}'`],
    ['insert out of order', `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_by, idempotency_key, updated_at) VALUES (gen_random_uuid(), '${t.siteId}', ${seq + 5}, 50, false, '${t.users.admin.id}', '${newKey()}', now())`],
    ['insert by a booth operator', `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_by, idempotency_key, updated_at) VALUES (gen_random_uuid(), '${t.siteId}', ${seq + 1}, 50, false, '${t.users.booth.id}', '${newKey()}', now())`],
    ['insert starting before the latest', `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_at, started_by, idempotency_key, updated_at) VALUES (gen_random_uuid(), '${t.siteId}', ${seq + 1}, 50, false, now() - interval '1 day', '${t.users.admin.id}', '${newKey()}', now())`],
    ['insert with a mark', `INSERT INTO tout_batch (id, site_id, seq, size, include_pass_cash, started_by, idempotency_key, handed_over_at, handed_over_by, handed_over_count, handed_over_kobo, updated_at) VALUES (gen_random_uuid(), '${t.siteId}', ${seq + 1}, 50, false, '${t.users.admin.id}', '${newKey()}', clock_timestamp(), '${t.users.admin.id}', 0, 0, now())`],
    ['half a mark', `UPDATE tout_batch SET handed_over_at = now() WHERE id = '${id}'`],
    ['a mark set by a booth operator', `UPDATE tout_batch SET handed_over_at = now(), handed_over_by = '${t.users.booth.id}', handed_over_count = 0, handed_over_kobo = 0 WHERE id = '${id}'`],
  ];
  for (const [what, sql] of cases) {
    const e = await sqlError(() => t.prisma.$executeRawUnsafe(sql));
    console.log(`  ${what}: ${e}`);
    assert.notEqual(e, 'NO ERROR', what);
  }
  // The size of the latest batch can be corrected (audited), not an older one's.
  assert.equal((await admin('PATCH', `/admin/tout/batches/${seq}`, { size: 40 })).status, 200);
  assert.equal((await admin('PATCH', '/admin/tout/batches/1', { size: 40 })).status, 409);
  assert.equal((await batch(seq)).size, 40);
});

// ------------------------------------------------------------------ A: the handed-over snapshot

test('T13 (A) handed over: the snapshot (its filled boxes) at that moment; a later payment is "taken after"; the snapshot never changes while the mark stands', async () => {
  // The batch filling now (oldest first): the oldest batch with a free box. 5 free at least, or a new batch.
  const filling = async () => {
    const bs = ((await admin('GET', '/admin/tout/batches')).body.batches as Array<{ seq: number; left: number }>).slice().reverse();
    return bs.find((b) => b.left > 0) ?? null;
  };
  let f = await filling();
  if (f === null || (await admin('GET', '/admin/tout')).body.balance.left < 5) {
    await startBatch(50);
    f = await filling();
  }
  const seq = f!.seq;
  for (let i = 0; i < 2; i++) assert.equal((await cash(t.users.booth, (await makeTicket(t)).id)).status, 201);
  const at = await batch(seq);
  const mark = await admin('POST', `/admin/tout/batches/${seq}/handed-over`);
  assert.equal(mark.status, 200, JSON.stringify(mark.body));
  assert.deepEqual([mark.body.handedOver.count, mark.body.handedOver.kobo], [at.used, at.kobo]);
  assert.deepEqual(mark.body.handedOver.after, { count: 0, kobo: 0 });
  assert.equal((await admin('POST', `/admin/tout/batches/${seq}/handed-over`)).status, 409, 'a double click marks once');
  const tk = await makeTicket(t);
  assert.equal((await cash(t.users.booth, tk.id)).status, 201);
  const later = await batch(seq);
  console.log(`  marked: ${mark.body.handedOver.count} payments, ${mark.body.handedOver.kobo} kobo; then one more: snapshot ${later.handedOver.count}/${later.handedOver.kobo}, taken after ${JSON.stringify(later.handedOver.after)}`);
  assert.equal(later.handedOver.count, at.used);
  assert.deepEqual(later.handedOver.after, { count: 1, kobo: tk.feeKobo });
  const id = (await t.prisma.toutBatch.findFirstOrThrow({ where: { siteId: t.siteId, seq } })).id;
  for (const [what, sql] of [
    ['snapshot count', `UPDATE tout_batch SET handed_over_count = handed_over_count + 1 WHERE id = '${id}'`],
    ['snapshot kobo', `UPDATE tout_batch SET handed_over_kobo = handed_over_kobo + 1 WHERE id = '${id}'`],
    ['mark time', `UPDATE tout_batch SET handed_over_at = handed_over_at + interval '1 minute' WHERE id = '${id}'`],
    ['marked by', `UPDATE tout_batch SET handed_over_by = '${t.users.booth.id}' WHERE id = '${id}'`],
  ]) {
    const e = await sqlError(() => t.prisma.$executeRawUnsafe(sql));
    console.log(`  change the ${what} while the mark stands: ${e}`);
    assert.notEqual(e, 'NO ERROR', what);
  }
});

test('T13b undo needs a reason (TOUT_HANDED_OVER_UNDONE); the mark can be set again; the history shows both', async () => {
  // The batch T13 marked.
  const seq = ((await admin('GET', '/admin/tout/batches')).body.batches as Array<{ seq: number; handedOver: unknown }>).find((b) => b.handedOver)!.seq;
  assert.equal((await admin('POST', `/admin/tout/batches/${seq}/handed-over/undo`, {})).status, 400);
  assert.equal((await admin('POST', `/admin/tout/batches/${seq}/handed-over/undo`, { reason: '  ' })).status, 400);
  const undo = await admin('POST', `/admin/tout/batches/${seq}/handed-over/undo`, { reason: 'Marked the wrong batch' });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.equal(undo.body.handedOver, null);
  assert.equal((await admin('POST', `/admin/tout/batches/${seq}/handed-over/undo`, { reason: 'again' })).status, 409);
  const again = await admin('POST', `/admin/tout/batches/${seq}/handed-over`);
  assert.equal(again.status, 200);
  const b = await batch(seq);
  console.log(`  history: ${b.history.map((h: { action: string; count: number; reason: string | null }) => `${h.action}(${h.count}${h.reason ? `, "${h.reason}"` : ''})`).join(' -> ')}; new snapshot ${b.handedOver.count}, after ${JSON.stringify(b.handedOver.after)}`);
  assert.deepEqual(b.history.map((h: { action: string }) => h.action), ['MARKED', 'UNDONE', 'MARKED']);
  assert.equal(b.history[1].reason, 'Marked the wrong batch');
  assert.equal(b.handedOver.count, b.used, 'the new snapshot includes the payment taken after the first mark');
  assert.deepEqual(b.handedOver.after, { count: 0, kobo: 0 });
});

// ------------------------------------------------------------------ T11: the audit

test('T11 every change is audited with the admin: settings, batch, size, mark, undo', async () => {
  const rows = await t.prisma.auditLog.findMany({
    where: { siteId: t.siteId, OR: [{ targetType: 'tout_batch' }, { action: 'SETTINGS_CHANGED' }] },
    orderBy: { occurredAt: 'asc' },
    select: { action: true, actorId: true, targetType: true, targetId: true, detail: true },
  });
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.action, (by.get(r.action) ?? 0) + 1);
  console.log(`  ${[...by].map(([a, k]) => `${a} ${k}`).join(', ')}`);
  for (const a of ['TOUT_BATCH_STARTED', 'TOUT_BATCH_SIZE_CHANGED', 'TOUT_HANDED_OVER', 'TOUT_HANDED_OVER_UNDONE', 'SETTINGS_CHANGED']) assert.ok((by.get(a) ?? 0) > 0, a);
  assert.ok(rows.every((r) => r.actorId === t.users.admin.id));
  assert.ok(rows.filter((r) => r.targetType === 'tout_batch').every((r) => /^\d+$/.test(r.targetId)), 'a batch is named by its number');
  const size = rows.find((r) => r.action === 'TOUT_BATCH_SIZE_CHANGED')!.detail as any;
  assert.deepEqual(size.size, { from: 30, to: 40 });
  const undone = rows.find((r) => r.action === 'TOUT_HANDED_OVER_UNDONE')!.detail as any;
  assert.equal(undone.reason, 'Marked the wrong batch');
  assert.equal(typeof undone.count, 'number');
  const s = rows.filter((r) => r.action === 'SETTINGS_CHANGED').map((r) => Object.keys(r.detail as object).join('+'));
  assert.ok(s.includes('toutWarnLeft'), s.join(','));
  assert.ok(!s.some((x) => x.includes('toutIncludePassCash')), 'TOUT-3: the pass-cash setting is never changed');
});

// ------------------------------------------------------------------ T12: no id, token or reference

test('T12 no id, token or payment reference in any Tout answer or in the Tout log lines', async () => {
  const answers: string[] = [];
  for (const path of ['/admin/tout', '/admin/tout/batches', '/admin/tout/days', '/admin/tout/day', '/admin/tout/months']) answers.push(JSON.stringify((await admin('GET', path)).body));
  answers.push(JSON.stringify((await startBatch()).body));
  const all = answers.join('\n');
  const tokens = await t.prisma.ticket.findMany({ where: { siteId: t.siteId }, select: { token: true } });
  console.log(`  ${answers.length} answers, ${all.length} characters: uuid ${UUID_RE.test(all)}, QRP_ reference ${/QRP_/.test(all)}, a ticket token ${tokens.some((x) => all.includes(x.token))}`);
  assert.ok(!UUID_RE.test(all));
  assert.ok(!/QRP_/.test(all));
  assert.ok(!tokens.some((x) => all.includes(x.token)));
  const lines = t.logs.filter((l) => /tout/i.test(l));
  console.log(`  Tout log lines: ${lines.length}, e.g. ${lines.slice(-1)[0]?.replace(UUID_RE, '<actor account id>')}`);
  for (const l of lines) {
    // The only id in a Tout line is the generic audit line's "by <actor account id>" (every audited action, since Sprint 1).
    assert.ok(!UUID_RE.test(l.replace(/ by [0-9a-f-]{36}( AuditService)?$/i, '')), l.replace(UUID_RE, '<uuid>'));
    assert.ok(!/QRP_|kobo|Naira|₦/.test(l), l);
  }
});

// ------------------------------------------------------------------ T3 (B): Tout never blocks cash

test('T3 (B) with the Tout table locked by another connection, a booth cash payment completes at normal speed; the Tout page says unavailable', async () => {
  const other = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  let lockHeld = true;
  // Only the Tout table: the booth's cash path never touches it (see .evidence/TOUT-1.txt, the statements of one cash payment).
  const holder = other.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE tout_batch IN ACCESS EXCLUSIVE MODE');
      locked();
      // Released by the test, or after 5 s at the latest: a cash path that waits for it then shows up as slow, never hangs.
      await Promise.race([held, new Promise((r) => setTimeout(r, 5000))]);
    },
    { timeout: 30_000, maxWait: 10_000 },
  ).finally(() => (lockHeld = false));
  try {
    await isLocked;
    const tk = await makeTicket(t);
    const t0 = Date.now();
    const res = await cash(t.users.booth, tk.id);
    const ms = Date.now() - t0;
    const stillHeld = lockHeld;
    const paid = await t.prisma.ticket.findUniqueOrThrow({ where: { id: tk.id }, select: { paymentStatus: true } });
    const t1 = Date.now();
    const page = await admin('GET', '/admin/tout');
    const pageMs = Date.now() - t1;
    console.log(`  cash: HTTP ${res.status} in ${ms} ms, ticket ${paid.paymentStatus}, lock still held: ${stillHeld}; Tout page: HTTP ${page.status} in ${pageMs} ms: "${page.body.message}"`);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(paid.paymentStatus, 'PAID');
    assert.ok(stillHeld, 'the payment completed while the Tout table was still locked');
    assert.ok(ms < 2000, `the cash payment took ${ms} ms`);
    assert.equal(page.status, 503);
  } finally {
    release();
    await holder.catch(() => undefined);
    await other.$disconnect();
  }
});

// ------------------------------------------------------------------ T4: the cash path never knows Tout

test('T4 source scan: the payments, tickets and scans modules never reference Tout', () => {
  const root = join(__dirname, '..', '..', 'src');
  const hits: string[] = [];
  let files = 0;
  for (const dir of ['payments', 'tickets', 'scans']) {
    for (const f of readdirSync(join(root, dir))) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      files += 1;
      const src = readFileSync(join(root, dir, f), 'utf8');
      if (/tout/i.test(src)) hits.push(`${dir}/${f}`);
    }
  }
  console.log(`  ${files} files scanned; referencing Tout: ${hits.length ? hits.join(', ') : 'none'}`);
  assert.deepEqual(hits, []);
});
