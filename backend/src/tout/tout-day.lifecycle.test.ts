import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp } from '../test-support/app';
import { as } from '../test-support/tickets';
import { paidPass } from '../test-support/passes';
import { batchAt, cardAt, cashAt, passCashAt } from '../test-support/tout';

/**
 * TOUT-3: the day page (GET /admin/tout/day) and the oldest-first pool (.evidence/TOUT-3-plan.md,
 * approved 2026-12-16 with the owner's decision: option A). Real Postgres and Redis. Batches and
 * payments are written by SQL at fixed instants in the past (Lagos is UTC+1: Lagos midnight is
 * 23:00Z). Each scenario has a site of its own (a fresh test app), so the pools never mix.
 */

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** paidAt [i] minutes after [base] (ISO, UTC). */
const plus = (base: string, minutes: number) => new Date(new Date(base).getTime() + minutes * 60_000).toISOString();

async function withSite(fn: (t: TestApp, day: (date?: string) => Promise<any>) => Promise<void>) {
  const t = await bootTestApp();
  try {
    const day = async (date?: string) => {
      const res = await as(t, t.users.admin.id, 'GET', `/admin/tout/day${date ? `?date=${date}` : ''}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body;
    };
    await fn(t, day);
  } finally {
    await t.close();
  }
}

const slots = (d: any) => d.tickets.map((x: any) => x.slot);
const stripLine = (d: any) => d.batches.map((b: any) => `${b.seq}: before ${b.usedBefore}, this day ${b.usedThisDay}, free ${b.free}`).join(' | ');

test('S1 + S8 oldest first across days; the day adds up (tickets = used, cash = usedKobo, carries over = next carried in, strips = size)', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-01T08:00:00Z', 50);
    for (let i = 0; i < 45; i++) await cashAt(t, plus('2026-11-01T09:00:00Z', i));
    await batchAt(t, 2, '2026-11-02T08:00:00Z', 50);
    for (let i = 0; i < 10; i++) await cashAt(t, plus('2026-11-02T09:00:00Z', i));
    const d1 = await day('2026-11-01');
    const d2 = await day('2026-11-02');
    const d3 = await day('2026-11-03');
    for (const d of [d1, d2, d3]) console.log(`  ${d.date}: ${JSON.stringify(d.figures)}; strips ${stripLine(d)}; over ${d.over}`);
    console.log(`  ${d2.date} slots: ${slots(d2).join(' ')}`);
    assert.deepEqual(d2.figures, { carriedIn: 5, received: 50, used: 10, usedKobo: d2.figures.usedKobo, carriesOver: 45 });
    assert.deepEqual(slots(d2), ['1·46', '1·47', '1·48', '1·49', '1·50', '2·1', '2·2', '2·3', '2·4', '2·5']);
    assert.deepEqual(d2.batches.map((b: any) => [b.seq, b.usedBefore, b.usedThisDay, b.free, b.receivedThisDay]), [[1, 45, 5, 0, false], [2, 0, 5, 45, true]]);
    // Day 1 shows batch 1 only (batch 2 was given the next day), 45 used, 5 free.
    assert.deepEqual(d1.batches.map((b: any) => [b.seq, b.usedBefore, b.usedThisDay, b.free]), [[1, 0, 45, 5]]);
    assert.equal(d1.figures.carriesOver, 5);
    // Day 3: no cash; batch 1 is full (not shown), batch 2 has 45 free.
    assert.deepEqual(d3.batches.map((b: any) => [b.seq, b.usedBefore, b.usedThisDay, b.free]), [[2, 5, 0, 45]]);
    assert.deepEqual(d3.tickets, []);
    // S8: the day adds up.
    for (const [a, b] of [[d1, d2], [d2, d3]]) {
      assert.equal(a.tickets.length, a.figures.used, a.date);
      assert.equal(a.tickets.reduce((s: number, x: any) => s + x.kobo, 0), a.figures.usedKobo, a.date);
      assert.equal(a.figures.carriesOver, a.figures.carriedIn + a.figures.received - a.figures.used, a.date);
      assert.equal(b.figures.carriedIn, a.figures.carriesOver, `${a.date} -> ${b.date}`);
      for (const s of a.batches) assert.equal(s.usedBefore + s.usedThisDay + s.free, s.size, `${a.date} batch ${s.seq}`);
    }
    // The same numbers as the day-wise table (one source).
    const dw = (await as(t, t.users.admin.id, 'GET', '/admin/tout/days?from=2026-11-01&to=2026-11-03')).body.days;
    for (const [r, d] of [[dw[0], d1], [dw[1], d2], [dw[2], d3]]) {
      assert.deepEqual([r.carriedIn, r.received, r.used, r.usedKobo, r.carriedOver], [d.figures.carriedIn, d.figures.received, d.figures.used, d.figures.usedKobo, d.figures.carriesOver], r.date);
    }
    console.log(`  S8: tickets = used, cash = usedKobo, carries over = next day's carried in, strips = size; the day-wise rows agree`);
  });
});

test('S2 over-use, then new slots: 8 tickets on 5 slots -> 3 "over" (no box); the next batch gives them its first boxes, still flagged over at the time', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-01T08:00:00Z', 5);
    for (let i = 0; i < 8; i++) await cashAt(t, plus('2026-11-01T09:00:00Z', i));
    const before = await day('2026-11-01');
    console.log(`  before batch 2: ${JSON.stringify(before.figures)}, over ${before.over}, slots ${slots(before).map((s: string | null) => s ?? 'over').join(' ')}`);
    assert.equal(before.figures.carriesOver, -3);
    assert.equal(before.over, 3);
    assert.deepEqual(slots(before), ['1·1', '1·2', '1·3', '1·4', '1·5', null, null, null]);
    assert.deepEqual(before.tickets.map((x: any) => x.overAtTheTime), [false, false, false, false, false, true, true, true]);
    await batchAt(t, 2, '2026-11-02T08:00:00Z', 5);
    const after = await day('2026-11-01');
    const d2 = await day('2026-11-02');
    console.log(`  after batch 2: day 1 slots ${slots(after).join(' ')} (over at the time: ${after.tickets.filter((x: any) => x.overAtTheTime).length}), over at day 1's end ${after.over}`);
    console.log(`  day 2: ${JSON.stringify(d2.figures)}; strips ${stripLine(d2)}`);
    assert.deepEqual(slots(after), ['1·1', '1·2', '1·3', '1·4', '1·5', '2·1', '2·2', '2·3']);
    assert.deepEqual(after.tickets.map((x: any) => x.overAtTheTime), [false, false, false, false, false, true, true, true]);
    assert.equal(after.over, 3, 'at the end of day 1 they were still short');
    assert.deepEqual(after.figures, before.figures, 'a past day\'s numbers never change');
    assert.deepEqual(d2.figures, { carriedIn: -3, received: 5, used: 0, usedKobo: 0, carriesOver: 2 });
    assert.deepEqual(d2.batches.map((b: any) => [b.seq, b.usedBefore, b.usedThisDay, b.free, b.receivedThisDay]), [[2, 3, 0, 2, true]]);
  });
});

test('S3 two batches in one day: both strips; the older one fills first (1·2, 1·3, then 2·1, 2·2); received = both sizes', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-03T08:00:00Z', 3);
    await cashAt(t, '2026-11-03T09:00:00Z');
    await batchAt(t, 2, '2026-11-03T12:00:00Z', 3);
    for (let i = 0; i < 4; i++) await cashAt(t, plus('2026-11-03T13:00:00Z', i));
    const d = await day('2026-11-03');
    console.log(`  ${JSON.stringify(d.figures)}; strips ${stripLine(d)}; slots ${slots(d).join(' ')}`);
    assert.deepEqual(slots(d), ['1·1', '1·2', '1·3', '2·1', '2·2']);
    assert.deepEqual(d.figures, { carriedIn: 0, received: 6, used: 5, usedKobo: d.figures.usedKobo, carriesOver: 1 });
    assert.deepEqual(d.batches.map((b: any) => [b.seq, b.usedThisDay, b.free, b.receivedThisDay]), [[1, 3, 0, true], [2, 2, 1, true]]);
  });
});

test('S4 at a batch\'s start: with the pool full, a payment at exactly the new batch\'s start takes its box 1, not over; 1 microsecond before: over at the time', async () => {
  const run = async (paidAt: string) => {
    let out!: any;
    await withSite(async (t, day) => {
      await batchAt(t, 1, '2026-11-04T08:00:00Z', 1);
      await cashAt(t, '2026-11-04T09:00:00Z');
      await batchAt(t, 2, '2026-11-04T12:00:00Z', 1);
      await cashAt(t, paidAt);
      out = (await day('2026-11-04')).tickets[1];
    });
    return out;
  };
  const exact = await run('2026-11-04T12:00:00.000000Z');
  const before = await run('2026-11-04T11:59:59.999999Z');
  console.log(`  at the start: slot ${exact.slot}, over at the time ${exact.overAtTheTime}; 1 µs before: slot ${before.slot}, over at the time ${before.overAtTheTime}`);
  assert.deepEqual([exact.slot, exact.overAtTheTime], ['2·1', false]);
  assert.deepEqual([before.slot, before.overAtTheTime], ['2·1', true]);
});

test('S5 tie-break: two payments with the same paid_at keep the same order and boxes on every read (ordered by payment id, never shown)', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-05T08:00:00Z', 5);
    const a = await cashAt(t, '2026-11-05T09:00:00Z');
    const b = await cashAt(t, '2026-11-05T09:00:00Z');
    const c = await cashAt(t, '2026-11-05T09:00:00Z');
    const reads: string[] = [];
    for (let i = 0; i < 5; i++) reads.push((await day('2026-11-05')).tickets.map((x: any) => `${x.slot}=${x.ticketNumber}`).join(' '));
    const byId = [a, b, c].sort((x, y) => (x.paymentId < y.paymentId ? -1 : 1)).map((x, i) => `1·${i + 1}=${x.ticketNumber}`).join(' ');
    console.log(`  5 reads: ${new Set(reads).size} distinct; ${reads[0]}; by payment id: ${byId}`);
    assert.equal(new Set(reads).size, 1);
    assert.equal(reads[0], byId);
  });
});

test('S6 + S11 what counts: only ticket cash from the first batch\'s moment (not pass cash, even with the old column set; not card; not earlier cash); no id, reference, token or plate in the answer', async () => {
  await withSite(async (t, day) => {
    const early = await cashAt(t, '2026-11-06T07:00:00Z'); // before the first batch: never counted
    await batchAt(t, 1, '2026-11-06T08:00:00Z', 50, true); // the old include_pass_cash set: ignored
    await cardAt(t, '2026-11-06T09:00:00Z');
    await passCashAt(t, '2026-11-06T09:30:00Z', 'Tout Day Pass');
    const pass = await paidPass(t, 'Another Pass'); // a pass with a plate in the same site
    const tk = await cashAt(t, '2026-11-06T10:00:00Z');
    const d = await day('2026-11-06');
    console.log(`  ${JSON.stringify(d.figures)}; tickets ${d.tickets.map((x: any) => `${x.slot} ${x.ticketNumber}`).join(', ')}`);
    assert.deepEqual(d.figures, { carriedIn: 0, received: 50, used: 1, usedKobo: tk.feeKobo, carriesOver: 49 });
    assert.deepEqual(d.tickets.map((x: any) => x.ticketNumber), [tk.ticketNumber]);
    assert.ok(!d.tickets.some((x: any) => x.ticketNumber === early.ticketNumber));
    // S11: the answer carries ticket number, vehicle type, operator's name, time and amount only.
    assert.deepEqual(Object.keys(d.tickets[0]).sort(), ['at', 'batch', 'box', 'kobo', 'operator', 'overAtTheTime', 'slot', 'ticketNumber', 'vehicle']);
    const all = JSON.stringify(d);
    const tokens = await t.prisma.ticket.findMany({ where: { siteId: t.siteId }, select: { token: true } });
    const plates = await t.prisma.pass.findMany({ where: { siteId: t.siteId }, select: { plate: true } });
    console.log(`  S11: ${all.length} characters: uuid ${UUID_RE.test(all)}, QRP_ ${/QRP_/.test(all)}, a token ${tokens.some((x) => all.includes(x.token))}, a plate (${plates.length} passes) ${plates.some((x) => all.includes(x.plate))}`);
    assert.ok(!UUID_RE.test(all));
    assert.ok(!/QRP_/.test(all));
    assert.ok(!tokens.some((x) => all.includes(x.token)));
    assert.ok(plates.length >= 2 && !plates.some((x) => all.includes(x.plate)));
    void pass;
  });
});

test('S7 Lagos days: 22:59:59Z is the earlier day, 23:00:00Z the next, on the day page and in the day-wise rows', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-07T08:00:00Z', 50);
    await cashAt(t, '2026-11-07T22:59:59Z');
    await cashAt(t, '2026-11-07T23:00:00Z');
    const a = await day('2026-11-07');
    const b = await day('2026-11-08');
    const dw = (await as(t, t.users.admin.id, 'GET', '/admin/tout/days?from=2026-11-07&to=2026-11-08')).body.days;
    console.log(`  7 Nov: used ${a.figures.used} (${a.tickets.map((x: any) => x.slot).join(' ')}); 8 Nov: used ${b.figures.used} (${b.tickets.map((x: any) => x.slot).join(' ')}); day-wise ${dw.map((r: any) => r.used).join(', ')}`);
    assert.deepEqual([a.figures.used, b.figures.used], [1, 1]);
    assert.deepEqual([slots(a), slots(b)], [['1·1'], ['1·2']]);
    assert.deepEqual(dw.map((r: any) => r.used), [1, 1]);
  });
});

test('S9 navigation and the empty states: no batch; before the first batch\'s day; the first day; today; bad and future dates are 400', async () => {
  await withSite(async (t, day) => {
    const none = await day('2026-11-01');
    console.log(`  no batch: "${none.message}", figures ${none.figures}, prev ${none.prev}, next ${none.next}`);
    assert.equal(none.message, 'No batch recorded yet');
    assert.equal(none.figures, null);
    assert.deepEqual([none.batches, none.tickets], [[], []]);
    await batchAt(t, 1, '2026-11-09T08:00:00Z', 50);
    const early = await day('2026-11-08');
    const first = await day('2026-11-09');
    const second = await day('2026-11-10');
    const today = await day();
    console.log(`  8 Nov: "${early.message}" prev ${early.prev} next ${early.next}; 9 Nov: prev ${first.prev} next ${first.next}; 10 Nov: prev ${second.prev}; today ${today.date}: today ${today.today}, next ${today.next}`);
    assert.equal(early.message, 'Counting starts on 2026-11-09, the day of the first batch from Tout.');
    assert.deepEqual([early.figures, early.prev, early.next], [null, null, '2026-11-09']);
    assert.deepEqual([first.prev, first.next, first.firstDay], [null, '2026-11-10', '2026-11-09']);
    assert.equal(first.figures.carriedIn, 0);
    assert.equal(second.prev, '2026-11-09');
    assert.deepEqual([today.today, today.next], [true, null]);
    const statuses: string[] = [];
    for (const q of ['2026-02-30', 'yesterday', '2026-1-01', '2999-01-01']) {
      const r = await as(t, t.users.admin.id, 'GET', `/admin/tout/day?date=${q}`);
      statuses.push(`${q}: ${r.status}`);
      assert.equal(r.status, 400, q);
    }
    console.log(`  ${statuses.join(', ')}`);
  });
});

test('S10 handed over: the snapshot is the batch\'s filled boxes and their cash; a later ticket filling its last box is "taken after"; once full, nothing more', async () => {
  await withSite(async (t) => {
    const admin = (method: string, path: string) => as(t, t.users.admin.id, method, path);
    await batchAt(t, 1, '2026-11-10T08:00:00Z', 3);
    const a = await cashAt(t, '2026-11-10T09:00:00Z');
    const b = await cashAt(t, '2026-11-10T09:01:00Z');
    await batchAt(t, 2, '2026-11-11T08:00:00Z', 3);
    const mark = await admin('POST', '/admin/tout/batches/1/handed-over');
    assert.equal(mark.status, 200, JSON.stringify(mark.body));
    const c = await cashAt(t, '2026-11-11T09:00:00Z'); // the oldest free box: batch 1's third
    const d = await cashAt(t, '2026-11-11T09:01:00Z'); // batch 1 full: batch 2's first
    const one = (await admin('GET', '/admin/tout/batches')).body.batches.find((x: any) => x.seq === 1);
    console.log(`  snapshot ${mark.body.handedOver.count} boxes, ${mark.body.handedOver.kobo} kobo; then 2 tickets: batch 1 ${one.used}/${one.size}, taken after ${JSON.stringify(one.handedOver.after)}`);
    assert.deepEqual([mark.body.handedOver.count, mark.body.handedOver.kobo], [2, a.feeKobo + b.feeKobo]);
    assert.equal(one.used, 3);
    assert.deepEqual(one.handedOver.after, { count: 1, kobo: c.feeKobo });
    void d;
  });
});

test('S13 commit order: a payment timed earlier but saved later takes its place by time; the newer ticket moves one box, then it settles; an earlier day never changes', async () => {
  await withSite(async (t, day) => {
    await batchAt(t, 1, '2026-11-12T08:00:00Z', 10);
    await cashAt(t, '2026-11-12T09:00:00Z');
    const sheet = async (date: string) => JSON.stringify({ ...(await day(date)), asOf: undefined }); // asOf: the time of the answer
    const past0 = await sheet('2026-11-12');
    const newer = await cashAt(t, '2026-11-13T10:00:05Z');
    const firstRead = (await day('2026-11-13')).tickets.find((x: any) => x.ticketNumber === newer.ticketNumber).slot;
    // A payment whose transaction started at 10:00:00 (its paid_at) commits after the one above.
    const late = await cashAt(t, '2026-11-13T10:00:00Z');
    const reads: string[] = [];
    for (let i = 0; i < 5; i++) reads.push((await day('2026-11-13')).tickets.map((x: any) => `${x.slot}=${x.ticketNumber === newer.ticketNumber ? 'newer' : x.ticketNumber === late.ticketNumber ? 'late' : '?'}`).join(' '));
    const past1 = await sheet('2026-11-12');
    console.log(`  newer ticket first read ${firstRead}; after the late commit: ${reads[0]} (${new Set(reads).size} distinct over 5 reads); 12 Nov unchanged: ${past0 === past1}`);
    assert.equal(firstRead, '1·2');
    assert.equal(reads[0], '1·2=late 1·3=newer');
    assert.equal(new Set(reads).size, 1);
    assert.equal(past1, past0);
  });
});
