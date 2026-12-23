import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PrismaClient, type Prisma } from '@prisma/client';
import { assertRefusedBy, assertUniqueRefused, attemptInRollback, buildFixture, rawInsertPayment, rawInsertTicket, requireDatabase, type Fixture } from '../test-support/db';

/**
 * TERM-1 (0016): what the DATABASE refuses for a card terminal payment, with
 * raw SQL, so nothing in our code stands in between. The top rule: a terminal
 * payment becomes SUCCESS or DUPLICATE only with Paystack's own verify answer
 * for THIS request stored on it: paid, our exact kobo, NGN, the payment's mode.
 */

requireDatabase();
const prisma = new PrismaClient();
after(() => prisma.$disconnect());

const hex = () => randomBytes(8).toString('hex');

interface Row {
  id: string;
  code: string;
  terminal: string;
}

/** A PENDING terminal payment, by default with its request made and pushed. */
async function insertTerminal(tx: Prisma.TransactionClient, fx: Fixture, ticketId: string, over: Record<string, string | null> = {}): Promise<Row> {
  const code = `PRQ_${hex()}`;
  const terminal = `T${hex()}`;
  const cols: Record<string, string | null> = {
    id: 'gen_random_uuid()',
    site_id: `'${fx.siteId}'::uuid`,
    ticket_id: `'${ticketId}'::uuid`,
    amount_kobo: '50000',
    method: `'TERMINAL'`,
    provider: `'PAYSTACK_TERMINAL'`,
    reference: `'qrp-${hex()}'`,
    idempotency_key: `'${hex()}${hex()}'`,
    operator_id: `'${fx.boothOpId}'::uuid`,
    gate_id: `'${fx.boothGateId}'::uuid`,
    device_ref: `'test-device'`,
    status: `'PENDING'`,
    terminal_id: `'${terminal}'`,
    terminal_mode: `'test'`,
    gateway_reference: `'${code}'`,
    terminal_request_id: `'7001'`,
    terminal_offline_ref: `'${hex()}'`,
    terminal_pushed_at: 'now()',
    updated_at: 'now()',
    ...over,
  };
  const keys = Object.keys(cols).filter((k) => cols[k] !== null);
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO payment (${keys.join(', ')}) VALUES (${keys.map((k) => cols[k]).join(', ')}) RETURNING id::text`,
  );
  return { id: rows[0].id, code, terminal };
}

const answer = (code: string, over: Record<string, unknown> = {}) => ({
  id: 7001,
  request_code: code,
  status: 'success',
  paid: true,
  amount: 50000,
  currency: 'NGN',
  domain: 'test',
  qrpark_confirmed_by: 'verify',
  ...over,
});

const confirm = (tx: Prisma.TransactionClient, id: string, event: unknown, status = 'SUCCESS') =>
  tx.$executeRawUnsafe(
    `UPDATE payment SET status = '${status}', paid_at = ${status === 'SUCCESS' ? 'now()' : 'NULL'}, gateway_event = $1::jsonb WHERE id = $2::uuid`,
    event === null ? null : JSON.stringify(event),
    id,
  );

/** Runs [fn] on a fresh site and ticket; returns the database's refusal, or null. */
const onTicket = (fn: (tx: Prisma.TransactionClient, fx: Fixture, ticketId: string) => Promise<unknown>) =>
  attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const ticket = await rawInsertTicket(tx, fx);
    await fn(tx, fx, ticket.id);
  });

test('D1 a terminal payment: created PENDING, confirmed by its own verify answer, then its ticket may be PAID', async () => {
  assert.equal(
    await onTicket(async (tx, fx, ticketId) => {
      const p = await insertTerminal(tx, fx, ticketId);
      await confirm(tx, p.id, answer(p.code));
      await tx.$executeRawUnsafe(
        `UPDATE ticket SET payment_status = 'PAID', paid_payment_id = '${p.id}'::uuid, paid_at = now() WHERE id = '${ticketId}'::uuid`,
      );
    }),
    null,
  );
});

test('D2 THE TOP RULE: no SUCCESS and no DUPLICATE without the exact verify answer stored', async () => {
  const wrong: Array<[string, (code: string) => unknown]> = [
    ['no answer at all', () => null],
    ['no verify mark', (c) => answer(c, { qrpark_confirmed_by: undefined })],
    ['another mark', (c) => answer(c, { qrpark_confirmed_by: 'webhook' })],
    ['another request', () => answer('PRQ_someoneelse')],
    ['paid false', (c) => answer(c, { paid: false })],
    ['paid as text', (c) => answer(c, { paid: 'true' })],
    ['paid missing', (c) => answer(c, { paid: undefined })],
    ['one kobo less', (c) => answer(c, { amount: 49999 })],
    ['one kobo more', (c) => answer(c, { amount: 50001 })],
    ['amount as text', (c) => answer(c, { amount: '50000' })],
    ['amount missing', (c) => answer(c, { amount: undefined })],
    ['another currency', (c) => answer(c, { currency: 'USD' })],
    ['the other mode', (c) => answer(c, { domain: 'live' })],
    ['no mode', (c) => answer(c, { domain: undefined })],
    ['status pending', (c) => answer(c, { status: 'pending' })],
  ];
  for (const status of ['SUCCESS', 'DUPLICATE']) {
    for (const [what, event] of wrong) {
      const refusal = await onTicket(async (tx, fx, ticketId) => {
        const p = await insertTerminal(tx, fx, ticketId);
        await confirm(tx, p.id, event(p.code), status);
      });
      assert.ok(refusal !== null, `${status} accepted with: ${what}`);
      assert.match(refusal, /payment_terminal_guard|payment_duplicate_check/, `${status}, ${what}`);
    }
  }
});

test('D3 a terminal payment is never born confirmed', async () => {
  for (const status of ['SUCCESS', 'DUPLICATE', 'FAILED', 'ABANDONED']) {
    const refusal = await onTicket((tx, fx, ticketId) =>
      insertTerminal(tx, fx, ticketId, { status: `'${status}'`, paid_at: status === 'SUCCESS' ? 'now()' : null, gateway_event: `'{}'::jsonb` }),
    );
    assertRefusedBy(refusal, 'payment_terminal_guard');
  }
});

test('D4 one PENDING payment per terminal, across booths and operators; free again once it ended', async () => {
  const two = (endFirst: boolean) =>
    attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const [a, b] = [await rawInsertTicket(tx, fx), await rawInsertTicket(tx, fx)];
      const other = await tx.appUser.create({
        data: { siteId: fx.siteId, username: 'booth.two', name: 'b2', passwordHash: 'x', role: 'PAYMENT_OPERATOR', gateId: fx.boothGateId },
      });
      const first = await insertTerminal(tx, fx, a.id);
      if (endFirst) await tx.$executeRawUnsafe(`UPDATE payment SET status = 'ABANDONED' WHERE id = '${first.id}'::uuid`);
      await insertTerminal(tx, fx, b.id, { terminal_id: `'${first.terminal}'`, operator_id: `'${other.id}'::uuid` });
    });
  assertUniqueRefused(await two(false), 'terminal_id');
  assert.equal(await two(true), null);
});

test('D5 one PENDING per ticket and per operator hold across terminal and online payments', async () => {
  const pair = (sameTicket: boolean) =>
    attemptInRollback(prisma, async (tx) => {
      const fx = await buildFixture(tx);
      const a = await rawInsertTicket(tx, fx);
      const b = sameTicket ? a : await rawInsertTicket(tx, fx);
      const other = await tx.appUser.create({
        data: { siteId: fx.siteId, username: 'booth.two', name: 'b2', passwordHash: 'x', role: 'PAYMENT_OPERATOR', gateId: fx.boothGateId },
      });
      await insertTerminal(tx, fx, a.id);
      await rawInsertPayment(tx, fx, b.id, { method: 'CARD', operatorId: sameTicket ? other.id : fx.boothOpId });
    });
  assertUniqueRefused(await pair(true), 'ticket_id');
  assertUniqueRefused(await pair(false), 'operator_id');
});

test('D6 one request code belongs to one payment, for ever', async () => {
  const refusal = await attemptInRollback(prisma, async (tx) => {
    const fx = await buildFixture(tx);
    const [a, b] = [await rawInsertTicket(tx, fx), await rawInsertTicket(tx, fx)];
    const first = await insertTerminal(tx, fx, a.id);
    await tx.$executeRawUnsafe(`UPDATE payment SET status = 'ABANDONED' WHERE id = '${first.id}'::uuid`);
    await insertTerminal(tx, fx, b.id, { gateway_reference: `'${first.code}'` });
  });
  assertUniqueRefused(refusal, 'gateway_reference');
});

test('D7 nothing is pushed before the request is saved: a push needs the code, the id and the offline reference', async () => {
  for (const missing of ['gateway_reference', 'terminal_request_id', 'terminal_offline_ref']) {
    assertRefusedBy(await onTicket((tx, fx, t) => insertTerminal(tx, fx, t, { [missing]: null, terminal_pushed_at: null })), 'payment_terminal_request_check');
  }
  const none = { gateway_reference: null, terminal_request_id: null, terminal_offline_ref: null };
  assertRefusedBy(await onTicket((tx, fx, t) => insertTerminal(tx, fx, t, none)), 'payment_terminal_push_check');
  assert.equal(await onTicket((tx, fx, t) => insertTerminal(tx, fx, t, { ...none, terminal_pushed_at: null })), null, 'before the request: allowed');
  assertRefusedBy(
    await onTicket((tx, fx, t) => insertTerminal(tx, fx, t, { terminal_pushed_at: null, terminal_delivered_at: 'now()' })),
    'payment_terminal_push_check',
  );
});

test('D8 the terminal, the mode and the request never change; a push is never un-recorded', async () => {
  const changes = [
    `terminal_id = 'T_OTHER'`,
    `terminal_mode = 'live'`,
    `terminal_request_id = '9'`,
    `terminal_offline_ref = 'other'`,
    `gateway_reference = 'PRQ_other'`,
    `terminal_pushed_at = NULL, terminal_event_id = NULL, terminal_delivered_at = NULL`,
    `provider = 'PAYSTACK'`,
    `method = 'CARD'`,
    `amount_kobo = 1`,
  ];
  for (const change of changes) {
    const refusal = await onTicket(async (tx, fx, t) => {
      const p = await insertTerminal(tx, fx, t);
      await tx.$executeRawUnsafe(`UPDATE payment SET ${change} WHERE id = '${p.id}'::uuid`);
    });
    assert.match(refusal ?? 'ACCEPTED', /cannot change|never cleared/, change);
  }
});

test('D9 TERMINAL and PAYSTACK_TERMINAL go together, for a ticket, with a terminal and a mode; nobody else has them', async () => {
  const bad: Array<[Record<string, string | null>, RegExp]> = [
    [{ method: `'CARD'` }, /payment_method_provider_check/],
    [{ provider: `'PAYSTACK'` }, /payment_(method_provider|provider_gateway|terminal_columns)_check/],
    [{ provider: null }, /payment_(method_provider|provider_iff_not_cash|terminal_columns)_check/],
    [{ terminal_id: null }, /payment_terminal_columns_check/],
    [{ terminal_mode: null }, /payment_terminal_columns_check/],
    [{ terminal_mode: `'demo'` }, /payment_terminal_columns_check/],
    [{ terminal_id: `'a b'` }, /payment_terminal_columns_check/],
    [{ authorization_url: `'https://x'` }, /payment_terminal_columns_check/],
    [{ paystack_event: `'{}'::jsonb` }, /payment_terminal_columns_check/],
  ];
  for (const [over, expected] of bad) {
    assert.match((await onTicket((tx, fx, t) => insertTerminal(tx, fx, t, over))) ?? 'ACCEPTED', expected, JSON.stringify(over));
  }
  const onCash = await onTicket(async (tx, fx, t) => {
    const cash = await rawInsertPayment(tx, fx, t, { method: 'CASH' });
    await tx.$executeRawUnsafe(`UPDATE payment SET terminal_delivered_at = now() WHERE id = '${cash.id}'::uuid`);
  });
  assertRefusedBy(onCash, 'payment_terminal_columns_check');
});

test('D10 a terminal payment may go on the attention list, never confirmed with it', async () => {
  assert.equal(
    await onTicket(async (tx, fx, t) => {
      const p = await insertTerminal(tx, fx, t);
      await tx.$executeRawUnsafe(`UPDATE payment SET attention_reason = 'PART_PAYMENT', attention_at = now(), attention_amount_paid_kobo = 100 WHERE id = '${p.id}'::uuid`);
    }),
    null,
  );
  const refusal = await onTicket(async (tx, fx, t) => {
    const p = await insertTerminal(tx, fx, t);
    await tx.$executeRawUnsafe(`UPDATE payment SET attention_reason = 'PART_PAYMENT', attention_at = now() WHERE id = '${p.id}'::uuid`);
    await confirm(tx, p.id, answer(p.code));
  });
  assertRefusedBy(refusal, 'payment_attention_check');
});

test('D11 a card terminal belongs to one BOOTH of the site; the switch is off and needs a customer code', async () => {
  const gate = (fx: Fixture, id: string, set: string, tx: Prisma.TransactionClient) => tx.$executeRawUnsafe(`UPDATE gate SET ${set} WHERE id = '${id}'::uuid`);
  assert.equal(await onTicket((tx, fx) => gate(fx, fx.boothGateId, `card_terminal_id = '2872S934', card_terminal_name = 'Booth 1'`, tx)), null);
  assertRefusedBy(await onTicket((tx, fx) => gate(fx, fx.entryGateId, `card_terminal_id = '2872S934'`, tx)), 'gate_card_terminal_check');
  assertRefusedBy(await onTicket((tx, fx) => gate(fx, fx.exitGateId, `card_terminal_id = '2872S934'`, tx)), 'gate_card_terminal_check');
  assertRefusedBy(await onTicket((tx, fx) => gate(fx, fx.boothGateId, `card_terminal_name = 'no id'`, tx)), 'gate_card_terminal_check');
  assertRefusedBy(await onTicket((tx, fx) => gate(fx, fx.boothGateId, `card_terminal_id = 'a/b'`, tx)), 'gate_card_terminal_check');
  assertUniqueRefused(
    await onTicket(async (tx, fx) => {
      const b = await tx.gate.create({ data: { siteId: fx.siteId, code: 'BOOTH_2', name: 'b2', direction: 'BOOTH' } });
      await gate(fx, fx.boothGateId, `card_terminal_id = '2872S934'`, tx);
      await gate(fx, b.id, `card_terminal_id = '2872S934'`, tx);
    }),
    'site_id, card_terminal_id',
  );
  const setting = (fx: Fixture, set: string, tx: Prisma.TransactionClient) => tx.$executeRawUnsafe(`UPDATE site_setting SET ${set} WHERE site_id = '${fx.siteId}'::uuid`);
  await onTicket(async (tx, fx) => {
    const [row] = await tx.$queryRawUnsafe<Array<{ on: boolean; code: string | null }>>(
      `SELECT terminal_payments_enabled AS on, terminal_customer_code AS code FROM site_setting WHERE site_id = '${fx.siteId}'::uuid`,
    );
    assert.deepEqual(row, { on: false, code: null });
  }).then((refusal) => assert.equal(refusal, null));
  assertRefusedBy(await onTicket((tx, fx) => setting(fx, 'terminal_payments_enabled = true', tx)), 'site_setting_terminal_check');
  assertRefusedBy(await onTicket((tx, fx) => setting(fx, `terminal_customer_code = 'someone@example.com'`, tx)), 'site_setting_terminal_check');
  assert.equal(await onTicket((tx, fx) => setting(fx, `terminal_customer_code = 'CUS_abc123', terminal_payments_enabled = true`, tx)), null);
});
