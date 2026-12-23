import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, call, type TestApp } from '../test-support/app';

/** TERM-1 step 2: the admin's switch, customer code and each booth's terminal. Everything is audited. */

let t: TestApp;
before(async () => {
  t = await bootTestApp();
});
after(() => t?.close());
beforeEach(async () => {
  t.terminal.reset();
  await t.prisma.siteSetting.update({ where: { siteId: t.siteId }, data: { terminalPaymentsEnabled: false, terminalCustomerCode: null } });
  await t.prisma.gate.updateMany({ where: { siteId: t.siteId }, data: { cardTerminalId: null, cardTerminalName: null } });
});

const admin = async (method: string, path: string, body?: unknown) => call(t, method, path, { token: await t.accessToken(t.users.admin.id), body });
const settings = (body: object) => admin('PATCH', '/admin/settings', body);
const gate = (id: string, body: object) => admin('PATCH', `/admin/gates/${id}`, body);
const last = (action: string) => t.prisma.auditLog.findFirst({ where: { action: action as never, actorId: t.users.admin.id }, orderBy: { occurredAt: 'desc' } });
const count = (action: string) => t.prisma.auditLog.count({ where: { action: action as never, actorId: t.users.admin.id } });

test('A1 OFF by default; on only with a key and a customer code; audited without the code', async () => {
  let s = (await admin('GET', '/admin/settings')).body;
  assert.deepEqual([s.terminalPaymentsEnabled, s.terminalCustomerCode, s.terminalMode, s.terminalKeySet], [false, null, 'test', true]);
  assert.equal((await settings({ terminalPaymentsEnabled: true })).status, 409, 'no customer code');
  t.terminal.configured = false;
  assert.equal((await settings({ terminalPaymentsEnabled: true, terminalCustomerCode: 'CUS_abc1' })).status, 409, 'no key');
  assert.equal((await admin('GET', '/admin/settings')).body.terminalCustomerCode, null, 'nothing was saved');
  t.terminal.configured = true;
  const before = await count('TERMINAL_SETTINGS_CHANGED');
  const generalBefore = await count('SETTINGS_CHANGED');
  s = await settings({ terminalPaymentsEnabled: true, terminalCustomerCode: 'CUS_abc1' });
  assert.deepEqual([s.status, s.body.terminalPaymentsEnabled, s.body.terminalCustomerCode], [200, true, 'CUS_abc1']);
  assert.equal(await count('TERMINAL_SETTINGS_CHANGED'), before + 1);
  assert.equal(await count('SETTINGS_CHANGED'), generalBefore);
  const log = await last('TERMINAL_SETTINGS_CHANGED');
  assert.deepEqual(log!.detail, { terminalPaymentsEnabled: { from: false, to: true }, customerCodeChanged: true });
  assert.equal((await settings({ terminalCustomerCode: null })).status, 409, 'the code cannot go while it is on');
  assert.equal((await settings({ terminalPaymentsEnabled: false, terminalCustomerCode: null })).status, 200);
});

test('A2 a bad customer code, null for the switch, or the mode is 400; switching OFF needs no key', async () => {
  for (const body of [{ terminalCustomerCode: 'abc' }, { terminalCustomerCode: 'CUS_a b' }, { terminalCustomerCode: 5 }, { terminalPaymentsEnabled: null }, { terminalPaymentsEnabled: 'true' }, { terminalMode: 'live' }, { terminalKeySet: true }]) {
    assert.equal((await settings(body)).status, 400, JSON.stringify(body));
  }
  await settings({ terminalPaymentsEnabled: true, terminalCustomerCode: 'CUS_abc1' });
  t.terminal.configured = false;
  assert.equal((await settings({ terminalPaymentsEnabled: false })).status, 200);
});

test('A3 a booth\'s terminal: looked up at Paystack first, its name saved, audited; null removes it', async () => {
  t.terminal.lookups.set('T_100', { kind: 'found', name: 'Terminal one', status: 'active', domain: 'test' });
  const res = await gate(t.boothGateId, { cardTerminalId: ' T_100 ' });
  assert.deepEqual([res.status, res.body.cardTerminalId, res.body.cardTerminalName, res.body.cardTerminalStatus], [200, 'T_100', 'Terminal one', 'active']);
  assert.deepEqual((await last('GATE_TERMINAL_CHANGED'))!.detail, { code: 'BOOTH_1', terminalId: { from: null, to: 'T_100' }, terminalName: { from: null, to: 'Terminal one' } });
  assert.equal((await admin('GET', '/admin/gates')).body.find((g: { id: string }) => g.id === t.boothGateId).cardTerminalId, 'T_100');
  const off = await gate(t.boothGateId, { cardTerminalId: null });
  assert.deepEqual([off.status, off.body.cardTerminalId, off.body.cardTerminalName], [200, null, null]);
  assert.deepEqual((await last('GATE_TERMINAL_CHANGED'))!.detail, { code: 'BOOTH_1', terminalId: { from: 'T_100', to: null }, terminalName: { from: 'Terminal one', to: null } });
});

test('A4 not saved: unknown at Paystack 400, no answer or no key 503, the other mode 400, not a booth 400, a bad id 400', async () => {
  t.terminal.lookups.set('T_quiet', { kind: 'unknown' });
  t.terminal.lookups.set('T_live', { kind: 'found', name: 'x', status: 'active', domain: 'live' });
  t.terminal.lookups.set('T_ok', { kind: 'found', name: 'x', status: 'active', domain: 'test' });
  for (const [id, want] of [['T_none', 400], ['T_quiet', 503], ['T_live', 400], ['bad id', 400], ['', 400], ['a/../b', 400]] as const) {
    assert.equal((await gate(t.boothGateId, { cardTerminalId: id })).status, want, id);
  }
  assert.match((await gate(t.boothGateId, { cardTerminalId: 'T_none' })).body.message, /has no card terminal with this id/);
  assert.equal((await gate(t.entryGateId, { cardTerminalId: 'T_ok' })).status, 400);
  t.terminal.configured = false;
  assert.equal((await gate(t.boothGateId, { cardTerminalId: 'T_ok' })).status, 503);
  assert.equal(await t.prisma.gate.count({ where: { siteId: t.siteId, cardTerminalId: { not: null } } }), 0);
});

test('A5 one terminal, one booth: a second booth is refused 409; a rename beside it is audited apart', async () => {
  t.terminal.lookups.set('T_200', { kind: 'found', name: null, status: 'active', domain: 'test' });
  const other = await t.prisma.gate.create({ data: { siteId: t.siteId, code: 'BOOTH_2', name: 'Booth 2', direction: 'BOOTH' } });
  assert.equal((await gate(t.boothGateId, { cardTerminalId: 'T_200', name: 'Booth one' })).status, 200);
  assert.deepEqual((await last('GATE_UPDATED'))!.detail, { code: 'BOOTH_1', name: { from: 'Booth 1', to: 'Booth one' } });
  assert.equal((await gate(other.id, { cardTerminalId: 'T_200' })).status, 409);
});
