import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { bootTestApp, type TestApp } from './app';
import { fakeTicketNumber, fakeToken } from './db';
import { ensureCategory } from './tickets';
import { QUIET_LEAD_DAYS, QUIET_TAIL_DAYS, nextQuietWindow, plusDays, quietDay } from './quiet-days';

/**
 * quiet-days.ts, the helper the date-range tests use: windows never overlap
 * within a process, and a window holding a row of the site is refused (no
 * retry: the caller fails loudly).
 */

let t: TestApp;
before(async () => {
  t = await bootTestApp();
});
after(async () => {
  await t?.close();
});

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

test('many calls never overlap: each caller gets its own window, day-7 .. day+62, in order', async () => {
  const spans: Array<{ lo: number; hi: number; day: string }> = [];
  for (let i = 0; i < 40; i++) {
    const day = await quietDay(t.prisma, t.siteId);
    spans.push({ lo: dayMs(plusDays(day, -QUIET_LEAD_DAYS)), hi: dayMs(plusDays(day, QUIET_TAIL_DAYS)), day });
  }
  assert.equal(new Set(spans.map((s) => s.day)).size, 40, 'forty different days');
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const a = spans[i];
      const b = spans[j];
      assert.ok(a.hi < b.lo || b.hi < a.lo, `windows of ${a.day} and ${b.day} overlap`);
    }
  }
  // The two analytics tests' ranges fit inside a window: day-3 .. day+59.
  assert.ok(QUIET_LEAD_DAYS >= 3 && QUIET_TAIL_DAYS >= 59);
});

test('a window holding a ticket of this site is refused, loudly, and the day is never handed out', async () => {
  const { from, to } = nextQuietWindow();
  const cat = await ensureCategory(t);
  await t.prisma.$executeRawUnsafe(
    `INSERT INTO ticket (id, site_id, idempotency_key, token, ticket_number, operator_id, gate_id, device_ref,
       category_id, category_code, category_name, fee_kobo, issued_at, updated_at)
     SELECT gen_random_uuid(), $1::uuid, $2, $3, $4, $5::uuid, $6::uuid, 'quiet-days', c.id, c.code, c.name, c.price_kobo,
            ($7::date)::timestamp AT TIME ZONE 'Africa/Lagos' + interval '23 hours', now()
       FROM vehicle_category c WHERE c.id = $8::uuid`,
    t.siteId, randomUUID(), fakeToken(), fakeTicketNumber(), t.users.entry.id, t.entryGateId, to, cat.id,
  );
  await assert.rejects(quietDay(t.prisma, t.siteId), new RegExp(`window ${from}\\.\\.${to} is not empty for this site \\(1 tickets, 0 payments, 0 scans\\)`));
  // The next caller gets the next window, after the refused one.
  const day = await quietDay(t.prisma, t.siteId);
  assert.ok(plusDays(day, -QUIET_LEAD_DAYS) > to);
});

test('a window holding a scan of this site is refused too', async () => {
  const { from, to } = nextQuietWindow();
  await t.prisma.scanEvent.create({
    data: {
      siteId: t.siteId, kind: 'CHECK', result: 'INVALID_QR', gateId: t.exitGateId, operatorId: t.users.exit.id,
      deviceRef: 'quiet-days', occurredAt: new Date(`${from}T00:00:00+01:00`),
    },
  });
  await assert.rejects(quietDay(t.prisma, t.siteId), new RegExp(`window ${from}\\.\\.${to} is not empty for this site \\(0 tickets, 0 payments, 1 scans\\)`));
});
