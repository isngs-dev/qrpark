import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp, type TestUser } from '../test-support/app';
import { addOperator, issueTicket, scan } from '../test-support/scans';
import { as } from '../test-support/tickets';
import { gate, importedPass, paidPass, visits, withTriggerOff, type GatePass } from '../test-support/passes';

/**
 * PASS-3: passes at the gates, through the real app over HTTP against a real
 * database (POST /scans/entry, /scans/exit, /scans/check; the old
 * /tickets/validate and /tickets/check; the admin's visits). Booted with
 * captureLogs so the log tests can look for a token, a plate or a name.
 * Concurrency is in pass-gates.concurrency.lifecycle.test.ts, the database's
 * own rules in db/pass-visits.lifecycle.test.ts. Fail-when-removed runs are in
 * .evidence/PASS-3.txt.
 */

let t: TestApp;
let entry2: TestUser;
let exit2: TestUser;
const seen: GatePass[] = [];

before(async () => {
  t = await bootTestApp({ captureLogs: true });
  entry2 = await addOperator(t, 'entry.two', 'ENTRY_OPERATOR', t.entryGateId);
  exit2 = await addOperator(t, 'exit.two', 'EXIT_OPERATOR', t.exitGateId);
});
after(() => t?.close());

async function paid(holderName?: string) {
  const p = await paidPass(t, holderName);
  seen.push(p);
  return p;
}
async function imported(periods: Parameters<typeof importedPass>[1]) {
  const p = await importedPass(t, periods);
  seen.push(p);
  return p;
}
const enter = (p: GatePass, user = t.users.entry.id) => gate(t, 'entry', user, p.token);
const leave = (p: GatePass, user = t.users.exit.id) => gate(t, 'exit', user, p.token);
const check = (p: GatePass, user = t.users.exit.id) => gate(t, 'check', user, p.token);
const admin = (method: string, path: string, body?: unknown) => as(t, t.users.admin.id, method, path, body);

async function lastScan() {
  return t.prisma.scanEvent.findFirstOrThrow({ where: { siteId: t.siteId }, orderBy: { occurredAt: 'desc' } });
}

/** Moves a visit's times back (the trigger forbids it outside a test), so windows and days can be crossed. */
async function ageVisit(id: string, sqlInterval: string) {
  await withTriggerOff(
    t,
    'pass_visit',
    'pass_visit_guard',
    `UPDATE pass_visit SET entered_at = entered_at - $2::interval, exited_at = exited_at - $2::interval WHERE id = $1::uuid`,
    id,
    sqlInterval,
  );
}

const PASS_KEYS = ['customerCategory', 'holderName', 'plate', 'validUntil', 'vehicleType'];

// ------------------------------------------------------------------ entry

test('entry: PASS_IN opens one visit at this gate, by this operator, on the database clock; the five fields only', async () => {
  const p = await paid();
  const res = await enter(p);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result, 'PASS_IN');
  assert.deepEqual(Object.keys(res.body).sort(), ['pass', 'result', 'scannedAt']);
  assert.deepEqual(Object.keys(res.body.pass).sort(), PASS_KEYS);
  assert.equal(res.body.pass.holderName, p.holderName);
  assert.equal(res.body.pass.plate, p.plate);
  assert.deepEqual(res.body.pass.customerCategory, { code: 'GATE_TEST', name: 'Regular user' });
  assert.equal(res.body.pass.vehicleType, 'Car');

  const [v] = await visits(t, p.passId);
  assert.equal(v.entryGateId, t.entryGateId);
  assert.equal(v.entryOperatorId, t.users.entry.id);
  assert.equal(v.exitedAt, null);
  const event = await lastScan();
  assert.equal(event.kind, 'ENTRY');
  assert.equal(event.result, 'PASS_IN');
  assert.equal(event.passId, p.passId);
  assert.equal(event.ticketId, null);
  assert.equal(v.enteredAt!.getTime(), event.occurredAt.getTime(), 'entered_at is not the database time of the scan');
});

test('entry twice: PASS_INSIDE with since when and which gate; still one open visit; the admin-office line is the app\'s', async () => {
  const p = await paid();
  assert.equal((await enter(p)).body.result, 'PASS_IN');
  const again = await enter(p, entry2.id);
  assert.equal(again.body.result, 'PASS_INSIDE');
  const [v] = await visits(t, p.passId);
  assert.equal(again.body.insideSince, v.enteredAt!.toISOString());
  assert.deepEqual(again.body.entryGate, { code: 'ENTRY_1', name: 'Entry 1' });
  assert.equal(again.body.insideByYou, false, 'another operator entered it');
  assert.equal((await visits(t, p.passId)).length, 1);
});

test('condition 3: "your last attempt went through" only for the SAME operator within 5 minutes', async () => {
  const p = await paid();
  await enter(p);
  assert.equal((await enter(p)).body.insideByYou, true, 'same operator, just now');
  assert.equal((await enter(p, entry2.id)).body.insideByYou, false, 'another operator');
  const [v] = await visits(t, p.passId);
  await ageVisit(v.id, '4 minutes 50 seconds');
  assert.equal((await enter(p)).body.insideByYou, true, 'same operator, 4 min 50 s ago');
  await ageVisit(v.id, '20 seconds');
  assert.equal((await enter(p)).body.insideByYou, false, 'same operator, 5 min 10 s ago');
});

test('entry refused when expired (end date yesterday): PASS_EXPIRED with the last valid day, no visit', async () => {
  const p = await imported([{ start: -40, end: -1 }]);
  const res = await enter(p);
  assert.equal(res.body.result, 'PASS_EXPIRED');
  const [{ d }] = await t.prisma.$queryRawUnsafe<Array<{ d: string }>>(`SELECT (lagos_today() - 1)::text AS d`);
  assert.equal(res.body.validUntil, d);
  assert.equal(res.body.validFrom, null);
  assert.equal((await visits(t, p.passId)).length, 0);
  assert.equal((await lastScan()).result, 'PASS_EXPIRED');
});

test('entry refused when cancelled: PASS_CANCELLED, no visit (forced past pass_guard: a cancelled pass cannot normally hold a QR)', async () => {
  const p = await imported([{ start: -5, end: 20 }]);
  await withTriggerOff(t, 'pass', 'pass_guard', `UPDATE pass SET cancelled_at = now(), cancelled_by = $2::uuid, cancel_reason = 'test' WHERE id = $1::uuid`, p.passId, t.users.admin.id);
  const res = await enter(p);
  assert.equal(res.body.result, 'PASS_CANCELLED');
  assert.equal((await visits(t, p.passId)).length, 0);
  assert.equal((await check(p)).body.result, 'PASS_CANCELLED');
});

test('IMPORTED counts as valid; the end date is inclusive (a period ending TODAY lets the car in)', async () => {
  const p = await imported([{ start: -30, end: 0 }]);
  const res = await enter(p);
  assert.equal(res.body.result, 'PASS_IN');
  const [{ d }] = await t.prisma.$queryRawUnsafe<Array<{ d: string }>>(`SELECT lagos_today()::text AS d`);
  assert.equal(res.body.pass.validUntil, d);
});

test('validUntil at the gate: a chain of two advance renewals, and a gap between periods', async () => {
  const chain = await imported([{ start: -10, end: 5 }, { start: 6, end: 30 }, { start: 31, end: 60 }]);
  const [{ d60, d5, d10 }] = await t.prisma.$queryRawUnsafe<Array<{ d60: string; d5: string; d10: string }>>(
    `SELECT (lagos_today() + 60)::text AS d60, (lagos_today() + 5)::text AS d5, (lagos_today() + 10)::text AS d10`,
  );
  assert.equal((await check(chain)).body.pass.validUntil, d60, 'valid until the end of the last advance renewal');

  const gap = await imported([{ start: -10, end: 5 }, { start: 10, end: 40 }]);
  assert.equal((await check(gap)).body.pass.validUntil, d5, 'the run covering today ends before the gap');

  const inGap = await imported([{ start: -30, end: -1 }, { start: 10, end: 40 }]);
  const refused = await enter(inGap);
  assert.equal(refused.body.result, 'PASS_EXPIRED', 'not valid inside a gap');
  assert.equal(refused.body.validFrom, d10);
});

test('a ticket at the pass entry screen: NOT_A_PASS, nothing changes; unknown token NOT_FOUND; bad shape INVALID_QR', async () => {
  const tk = await issueTicket(t);
  const before = await t.prisma.ticket.findUniqueOrThrow({ where: { id: tk.id } });
  const res = await gate(t, 'entry', t.users.entry.id, tk.token);
  assert.deepEqual(Object.keys(res.body).sort(), ['result', 'scannedAt']);
  assert.equal(res.body.result, 'NOT_A_PASS');
  assert.deepEqual(await t.prisma.ticket.findUniqueOrThrow({ where: { id: tk.id } }), before);
  const event = await lastScan();
  assert.equal(event.ticketId, tk.id);
  assert.equal(event.kind, 'ENTRY');

  assert.equal((await gate(t, 'entry', t.users.entry.id, 'A'.repeat(43))).body.result, 'NOT_FOUND');
  assert.equal((await gate(t, 'entry', t.users.entry.id, 'not a token')).body.result, 'INVALID_QR');
});

test('entry is ENTRY_OPERATOR only, at an entry gate', async () => {
  const p = await paid();
  assert.equal((await gate(t, 'entry', t.users.exit.id, p.token)).status, 403);
  assert.equal((await gate(t, 'entry', t.users.booth.id, p.token)).status, 403);
  assert.equal((await visits(t, p.passId)).length, 0);
});

// ------------------------------------------------------------------- exit

test('exit: PASS_OUT closes the open visit at this gate; entry time and gate in the answer', async () => {
  const p = await paid();
  await enter(p);
  const res = await leave(p);
  assert.equal(res.body.result, 'PASS_OUT');
  assert.deepEqual(Object.keys(res.body).sort(), ['enteredAt', 'entryGate', 'pass', 'result', 'scannedAt']);
  assert.deepEqual(Object.keys(res.body.pass).sort(), PASS_KEYS);
  const [v] = await visits(t, p.passId);
  assert.equal(v.exitGateId, t.exitGateId);
  assert.equal(v.exitOperatorId, t.users.exit.id);
  assert.equal(v.expiredAtExit, false);
  assert.equal(v.unmatchedExit, null);
  const event = await lastScan();
  assert.equal(event.kind, 'EXIT');
  assert.equal(event.result, 'PASS_OUT');
  assert.equal(v.exitedAt!.getTime(), event.occurredAt.getTime());
});

test('exit never traps: expired with an open visit -> let out, flagged EXPIRED, visit closed', async () => {
  const p = await imported([{ start: -10, end: 0 }]);
  await enter(p);
  // The pass runs out while the car is inside: its period now ended yesterday.
  await withTriggerOff(t, 'pass_period', 'pass_period_guard', `UPDATE pass_period SET end_date = lagos_today() - 1 WHERE pass_id = $1::uuid`, p.passId);
  const res = await leave(p);
  assert.equal(res.status, 200);
  assert.equal(res.body.result, 'PASS_OUT_FLAGGED');
  assert.equal(res.body.flag, 'EXPIRED');
  const [v] = await visits(t, p.passId);
  assert.notEqual(v.exitedAt, null);
  assert.equal(v.expiredAtExit, true);
});

test('exit never traps: no open visit -> let out, flagged NO_OPEN_ENTRY; expired AND no visit -> also let out', async () => {
  const p = await paid();
  const res = await leave(p);
  assert.equal(res.status, 200);
  assert.equal(res.body.result, 'PASS_OUT_FLAGGED');
  assert.equal(res.body.flag, 'NO_OPEN_ENTRY');
  assert.equal(res.body.alsoExpired, false);
  const [v] = await visits(t, p.passId);
  assert.equal(v.unmatchedExit, 'NO_OPEN_ENTRY');
  assert.equal(v.enteredAt, null);

  const old = await imported([{ start: -40, end: -2 }]);
  const out = await leave(old);
  assert.equal(out.status, 200);
  assert.equal(out.body.result, 'PASS_OUT_FLAGGED');
  assert.equal(out.body.flag, 'NO_OPEN_ENTRY');
  assert.equal(out.body.alsoExpired, true);
});

test('a second gate exit within 2 minutes: let out, DUPLICATE_EXIT with the first exit time and gate', async () => {
  const p = await paid();
  await enter(p);
  const first = await leave(p);
  const second = await leave(p, exit2.id);
  assert.equal(second.status, 200);
  assert.equal(second.body.result, 'PASS_OUT_FLAGGED');
  assert.equal(second.body.flag, 'DUPLICATE_EXIT');
  assert.equal(second.body.previousExitAt, first.body.scannedAt);
  assert.deepEqual(second.body.previousExitGate, { code: 'EXIT_1', name: 'Exit 1' });
  const rows = await visits(t, p.passId);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].unmatchedExit, 'DUPLICATE_EXIT');
  assert.equal(rows[1].duplicateOfVisitId, rows[0].id);
  const event = await lastScan();
  assert.equal(`${event.kind} ${event.result}`, 'EXIT PASS_OUT_FLAGGED', 'the duplicate exit was not recorded');
  assert.equal(event.passId, p.passId);
  assert.equal(event.operatorId, exit2.id);
});

test('the 2-minute window: at 1 min 59 s DUPLICATE_EXIT; at 2 min 1 s NO_OPEN_ENTRY', async () => {
  const p = await paid();
  await enter(p);
  await leave(p);
  const [v] = await visits(t, p.passId);
  await ageVisit(v.id, '119 seconds');
  assert.equal((await leave(p)).body.flag, 'DUPLICATE_EXIT');

  const q = await paid();
  await enter(q);
  await leave(q);
  const [w] = await visits(t, q.passId);
  await ageVisit(w.id, '121 seconds');
  assert.equal((await leave(q)).body.flag, 'NO_OPEN_ENTRY');
});

test('condition 2: an ADMIN close does not start the duplicate window: a scan just after is NO_OPEN_ENTRY', async () => {
  const p = await paid();
  await enter(p);
  const [v] = await visits(t, p.passId);
  const closed = await admin('POST', `/admin/pass-visits/${v.id}/close`, { reason: 'Exit scan missed' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const res = await leave(p);
  assert.equal(res.body.result, 'PASS_OUT_FLAGGED');
  assert.equal(res.body.flag, 'NO_OPEN_ENTRY', 'an admin close is not a gate exit');
});

test('exit is EXIT_OPERATOR only', async () => {
  const p = await paid();
  assert.equal((await gate(t, 'exit', t.users.entry.id, p.token)).status, 403);
  assert.equal((await visits(t, p.passId)).length, 0);
});

// ------------------------------------------------------------------ check

test('check writes nothing but the scan row: inside and outside, from all three jobs', async () => {
  const p = await paid();
  const count = async () => ({
    visit: await t.prisma.passVisit.count({ where: { siteId: t.siteId } }),
    period: await t.prisma.passPeriod.count({ where: { siteId: t.siteId } }),
    payment: await t.prisma.payment.count({ where: { siteId: t.siteId } }),
    ticket: await t.prisma.ticket.count({ where: { siteId: t.siteId } }),
    audit: await t.prisma.auditLog.count({ where: { siteId: t.siteId } }),
    scan: await t.prisma.scanEvent.count({ where: { siteId: t.siteId } }),
  });
  const visitRows = async () => JSON.stringify(await visits(t, p.passId));

  let before = await count();
  const out = await check(p, t.users.booth.id);
  assert.equal(out.body.result, 'PASS_OK');
  assert.equal(out.body.inside, false);
  assert.deepEqual(await count(), { ...before, scan: before.scan + 1 });

  await enter(p);
  const v0 = await visitRows();
  before = await count();
  for (const user of [t.users.entry.id, t.users.booth.id, t.users.exit.id]) {
    const res = await check(p, user);
    assert.equal(res.body.result, 'PASS_OK');
    assert.equal(res.body.inside, true);
    assert.ok(res.body.insideSince);
    assert.deepEqual(Object.keys(res.body.pass).sort(), PASS_KEYS);
  }
  assert.deepEqual(await count(), { ...before, scan: before.scan + 3 });
  assert.equal(await visitRows(), v0, 'a check changed a visit');
  assert.equal((await lastScan()).kind, 'CHECK');
});

test('check of an expired pass: PASS_EXPIRED, nothing written but the scan row', async () => {
  const p = await imported([{ start: -40, end: -1 }]);
  const res = await check(p);
  assert.equal(res.body.result, 'PASS_EXPIRED');
  assert.equal((await visits(t, p.passId)).length, 0);
});

// ------------------------------------------------------ old app endpoints

test('the old endpoints never touch a visit: a pass at /tickets/validate or /tickets/check is PASS_NEEDS_NEW_APP', async () => {
  const p = await paid();
  await enter(p);
  const v0 = JSON.stringify(await visits(t, p.passId));
  for (const route of ['validate', 'check'] as const) {
    const res = await scan(t, route, route === 'validate' ? t.users.exit.id : t.users.entry.id, { token: p.token });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['result', 'scannedAt']);
    assert.equal(res.body.result, 'PASS_NEEDS_NEW_APP');
    const event = await lastScan();
    assert.equal(event.passId, p.passId);
    assert.equal(event.result, 'PASS_NEEDS_NEW_APP');
  }
  assert.equal(JSON.stringify(await visits(t, p.passId)), v0, 'an old app changed a visit');
});

test('tickets are unchanged: the same ticket through /tickets/* and /scans/* gives the same answer', async () => {
  const strip = (b: Record<string, unknown>) => {
    const { scannedAt: _s, ...rest } = b;
    return rest;
  };
  const cases: Array<[string, () => Promise<{ token: string }>]> = [
    ['unpaid', () => issueTicket(t, { unpaid: true })],
    ['expired', () => issueTicket(t, { expired: true })],
    ['paid, unused', () => issueTicket(t)],
  ];
  for (const [name, make] of cases) {
    const tk = await make();
    const a = await scan(t, 'check', t.users.booth.id, { token: tk.token });
    const b = await gate(t, 'check', t.users.booth.id, tk.token);
    assert.equal(a.status, b.status, name);
    assert.deepEqual(strip(b.body), strip(a.body), `check, ${name}`);
  }
  for (const [name, make] of cases.slice(0, 2)) {
    const tk = await make();
    const a = await scan(t, 'validate', t.users.exit.id, { token: tk.token });
    const b = await gate(t, 'exit', t.users.exit.id, tk.token);
    assert.deepEqual(strip(b.body), strip(a.body), `exit refusal, ${name}`);
  }
  // VALID once, then ALREADY_USED (usedByYou) through the other endpoint.
  const tk = await issueTicket(t);
  const valid = await gate(t, 'exit', t.users.exit.id, tk.token);
  assert.equal(valid.body.result, 'VALID');
  assert.deepEqual(Object.keys(valid.body).sort(), ['result', 'scannedAt', 'ticket']);
  const used = await scan(t, 'validate', t.users.exit.id, { token: tk.token });
  const usedGates = await gate(t, 'exit', t.users.exit.id, tk.token);
  assert.equal(used.body.result, 'ALREADY_USED');
  assert.equal(used.body.usedByYou, true);
  assert.deepEqual(strip(usedGates.body), strip(used.body));
  // Unknown and malformed.
  for (const token of ['B'.repeat(43), 'nope']) {
    assert.deepEqual(strip((await gate(t, 'exit', t.users.exit.id, token)).body), strip((await scan(t, 'validate', t.users.exit.id, { token })).body));
  }
});

test('a revoked pass token is NOT_FOUND everywhere', async () => {
  const p = await imported([{ start: -5, end: 20 }]);
  await t.prisma.$executeRawUnsafe(
    `UPDATE pass_token SET revoked_at = now(), revoked_by = $2::uuid, revoke_reason = 'test' WHERE pass_id = $1::uuid`,
    p.passId,
    t.users.admin.id,
  );
  assert.equal((await enter(p)).body.result, 'NOT_FOUND');
  assert.equal((await leave(p)).body.result, 'NOT_FOUND');
  assert.equal((await check(p)).body.result, 'NOT_FOUND');
  assert.equal((await visits(t, p.passId)).length, 0);
});

// -------------------------------------------------------- admin: visits

test('Close this visit: ADMIN only, reason required, audited, once; the audit view shows the reason', async () => {
  const p = await paid();
  await enter(p);
  const [v] = await visits(t, p.passId);
  assert.equal((await as(t, t.users.exit.id, 'POST', `/admin/pass-visits/${v.id}/close`, { reason: 'x' })).status, 403);
  assert.equal((await admin('POST', `/admin/pass-visits/${v.id}/close`, {})).status, 400);
  assert.equal((await admin('POST', `/admin/pass-visits/${v.id}/close`, { reason: '   ' })).status, 400);
  assert.equal((await admin('POST', `/admin/pass-visits/00000000-0000-4000-8000-000000000000/close`, { reason: 'x' })).status, 404);
  assert.equal((await admin('POST', `/admin/pass-visits/not-an-id/close`, { reason: 'x' })).status, 404);

  const ok = await admin('POST', `/admin/pass-visits/${v.id}/close`, { reason: 'Exit scan missed at closing' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.closedByAdmin.reason, 'Exit scan missed at closing');
  assert.equal(ok.body.closedByAdmin.by.id, t.users.admin.id);
  assert.equal(ok.body.open, false);
  const again = await admin('POST', `/admin/pass-visits/${v.id}/close`, { reason: 'again' });
  assert.equal(again.status, 409);
  assert.match(again.body.message, /already closed by admin/);

  const audits = await t.prisma.auditLog.findMany({ where: { siteId: t.siteId, action: 'PASS_VISIT_CLOSED', targetId: v.id } });
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].detail, { reason: 'Exit scan missed at closing' });
  const view = await admin('GET', '/admin/audit?action=PASS_VISIT_CLOSED');
  const rows = view.body.rows.filter((r: { targetType: string }) => r.targetType === 'pass_visit');
  assert.ok(rows.length >= 1, 'not in the audit view');
  assert.ok(JSON.stringify(rows).includes('Exit scan missed at closing'), 'the audit view does not show the reason');
  // A gate exit after it is not a duplicate of an admin close (condition 2 also covers this).
  const gateClosed = await gate(t, 'exit', t.users.exit.id, p.token);
  assert.equal(gateClosed.body.flag, 'NO_OPEN_ENTRY');
});

test('condition 1: Inside now highlights every open visit entered on an earlier Lagos day, with the count', async () => {
  const today = await paid();
  const yesterday = await paid();
  await enter(today);
  await enter(yesterday);
  const [old] = await visits(t, yesterday.passId);
  await ageVisit(old.id, '1 day 1 hour');

  const res = await admin('GET', '/admin/pass-visits?state=inside');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const rowOld = res.body.rows.find((r: { pass: { id: string } }) => r.pass.id === yesterday.passId);
  const rowNew = res.body.rows.find((r: { pass: { id: string } }) => r.pass.id === today.passId);
  assert.equal(rowOld.fromEarlierDay, true);
  assert.equal(rowNew.fromEarlierDay, false);
  const [{ inside, earlier }] = await t.prisma.$queryRawUnsafe<Array<{ inside: number; earlier: number }>>(
    `SELECT count(*)::int AS inside, count(*) FILTER (WHERE lagos_date(entered_at) < lagos_today())::int AS earlier
       FROM pass_visit WHERE site_id = $1::uuid AND exited_at IS NULL`,
    t.siteId,
  );
  assert.ok(earlier >= 1);
  assert.deepEqual(res.body.counts, { insideNow: inside, insideFromEarlierDay: earlier });
  // Oldest first.
  const times = res.body.rows.map((r: { entry: { at: string } }) => r.entry.at);
  assert.deepEqual(times, [...times].sort());
  // The pass page says the same.
  const page = await admin('GET', `/admin/passes/${yesterday.passId}`);
  assert.equal(page.body.insideNow.fromEarlierDay, true);
  assert.equal(page.body.visits.length, 1);
});

test('Visits lists: closed and flagged default to the last 7 Lagos days; flagged holds expired, unmatched and duplicate exits', async () => {
  const p = await paid();
  await enter(p);
  await leave(p);
  await leave(p); // duplicate
  const q = await paid();
  await leave(q); // no open entry
  const closed = await admin('GET', '/admin/pass-visits?state=closed');
  const flagged = await admin('GET', '/admin/pass-visits?state=flagged');
  const [{ from, to }] = await t.prisma.$queryRawUnsafe<Array<{ from: string; to: string }>>(
    `SELECT (lagos_today() - 6)::text AS from, lagos_today()::text AS to`,
  );
  assert.deepEqual(closed.body.range, { from, to });
  assert.deepEqual(flagged.body.range, { from, to });
  const ids = (b: { rows: Array<{ pass: { id: string }; flagged: boolean; unmatchedExit: string | null }> }) => b.rows;
  assert.ok(ids(closed.body).some((r) => r.pass.id === p.passId && !r.flagged));
  const mine = ids(flagged.body).filter((r) => r.pass.id === p.passId || r.pass.id === q.passId);
  assert.deepEqual(mine.map((r) => r.unmatchedExit).sort(), ['DUPLICATE_EXIT', 'NO_OPEN_ENTRY']);
  assert.ok(flagged.body.rows.every((r: { flagged: boolean }) => r.flagged));
  // Never phone or email in a visits row.
  assert.ok(!JSON.stringify(flagged.body).includes(p.phone) && !JSON.stringify(flagged.body).includes(p.email));
  assert.equal((await as(t, t.users.exit.id, 'GET', '/admin/pass-visits')).status, 403);
  assert.equal((await admin('GET', '/admin/pass-visits?state=nope')).status, 400);
});

// -------------------------------------------------- reports stay the same

test('reports unchanged by pass scans: finance, dashboard, booth and operator totals, transactions', async () => {
  const [{ d }] = await t.prisma.$queryRawUnsafe<Array<{ d: string }>>(`SELECT lagos_today()::text AS d`);
  const take = async () => {
    const finance = (await admin('GET', `/admin/reports/finance?from=${d}&to=${d}`)).body;
    const dashboard = (await admin('GET', `/admin/reports/dashboard?day=${d}`)).body;
    const tx = (await admin('GET', `/admin/reports/transactions?from=${d}&to=${d}`)).body;
    return JSON.stringify({ finance, dashboard, tx });
  };
  const p = await paid(); // the pass payment happens BEFORE the first snapshot
  const before = await take();
  for (let i = 0; i < 4; i++) {
    await enter(p);
    await check(p, t.users.booth.id);
    await leave(p);
    await leave(p);
  }
  await leave(await imported([{ start: -40, end: -2 }]));
  assert.equal(await take(), before, 'a pass scan moved a report');
});

// ---------------------------------------------------------------- privacy

test('no token, plate, name, phone or email in any log line (entry, exit, check, old endpoints, close)', async () => {
  const p = await paid('Chiamaka Nwosu');
  await enter(p);
  await check(p);
  await leave(p);
  await leave(p);
  await scan(t, 'validate', t.users.exit.id, { token: p.token });
  await enter(p);
  const [open] = (await visits(t, p.passId)).filter((v) => v.exitedAt === null);
  await admin('POST', `/admin/pass-visits/${open.id}/close`, { reason: 'test' });
  const logs = t.logs.join('\n');
  assert.ok(logs.includes(`pass ${p.passId}`), 'the scan log lines name the pass id');
  for (const s of seen) {
    for (const [what, needle] of [
      ['token', s.token],
      ['plate', s.plate],
      ['plate (normalised)', s.plate.replace(/[^A-Za-z0-9]/g, '')],
      ['holder name', s.holderName],
      ['phone', s.phone],
      ['email', s.email],
    ] as const) {
      assert.ok(!logs.includes(needle), `${what} found in a log line`);
    }
  }
});

test('operator replies never carry phone, email, receipt, pass id or token', async () => {
  const p = await paid();
  const bodies = [
    await enter(p),
    await enter(p),
    await check(p, t.users.booth.id),
    await leave(p),
    await leave(p),
    await check(p),
  ].map((r) => JSON.stringify(r.body));
  for (const body of bodies) {
    for (const needle of [p.phone, p.email, p.passId, p.token, 'receipt', 'phone', 'email']) {
      assert.ok(!body.includes(needle), `an operator reply carries ${needle === p.token ? 'the token' : needle}`);
    }
  }
});

test('the scan rows: every pass scan names its pass, never the scanned text', async () => {
  const p = await paid();
  const before = await t.prisma.scanEvent.count({ where: { passId: p.passId } });
  await enter(p);
  await check(p);
  await leave(p);
  const rows = await t.prisma.scanEvent.findMany({ where: { passId: p.passId }, orderBy: { occurredAt: 'asc' } });
  assert.equal(rows.length, before + 3);
  assert.deepEqual(rows.slice(-3).map((r) => `${r.kind} ${r.result}`), ['ENTRY PASS_IN', 'CHECK PASS_OK', 'EXIT PASS_OUT']);
  assert.ok(!JSON.stringify(rows).includes(p.token));
});
