import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TERMINAL_SETTLES_TO, boothTerminalsLabel, keepLive, liveState, switchOnBlock, terminalSaved, terminalStory } from '../lib/terminal-types.ts';
import { terminalModeResponse } from '../lib/terminal-mode-route.ts';
import { AUDIT_ACTION_LABELS, METHOD_LABELS, gatewayName } from '../lib/reports-types.ts';

/** TERM-1 step 3: the card terminal in the Admin Portal. Every decision is the backend's. */

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// ---------------------------------------------------------------- the LIVE bar

test('T1 the LIVE bar: only "live" is live and only "test" is test; anything else is "cannot tell", never a quiet test', () => {
  assert.equal(liveState('live'), 'live');
  assert.equal(liveState('test'), 'test');
  for (const v of [undefined, null, '', 'LIVE', 'prod', true, {}]) assert.equal(liveState(v), 'unknown', String(v));
});

test('T2 a check without an answer never takes the LIVE bar away', () => {
  assert.equal(keepLive('live', 'unknown'), 'live');
  assert.equal(keepLive('test', 'unknown'), 'unknown');
  assert.equal(keepLive('live', 'test'), 'test');
  assert.equal(keepLive('test', 'live'), 'live');
  assert.equal(keepLive('unknown', 'live'), 'live');
});

test('T3 the bar is in the shell of every signed-in page, says LIVE CARD PAYMENTS, is read from the backend, and never prints', () => {
  const layout = code('app/(portal)/layout.tsx');
  assert.match(layout, /getSettings\(\)/);
  assert.match(layout, /liveState\(settings\.ok \? settings\.data\.terminalMode : undefined\)/);
  assert.match(layout, /<LiveBar /);
  const bar = code('app/(portal)/live-bar.tsx');
  assert.match(bar, /LIVE CARD PAYMENTS/);
  assert.match(bar, /print:hidden/);
  assert.match(bar, /const pathname = usePathname\(\)/);
  assert.match(bar, /\}, \[pathname\]\);/, 'asked again on every page, so an open tab learns of it');
  assert.match(bar, /visibilitychange/, 'and when a tab is looked at again');
  assert.match(bar, /keepLive\(/);
  assert.match(code('app/(portal)/shell.tsx'), /\{liveBar\}/);
});

test('T4 the mode route: signed-in only; answers the mode and nothing else; an error is no answer', async () => {
  const calls: string[] = [];
  const backend = (body: unknown, status = 200) => (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url}`);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const none = await terminalModeResponse(undefined, backend({ terminalMode: 'live' }), 'http://b');
  assert.equal(none.status, 401);
  assert.equal(calls.length, 0);
  const ok = await terminalModeResponse('tok', backend({ terminalMode: 'live', terminalCustomerCode: 'CUS_x', displayName: 'M' }), 'http://b');
  assert.deepEqual(await ok.json(), { mode: 'live' });
  assert.deepEqual(calls, ['GET http://b/admin/settings']);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await (await terminalModeResponse('tok', backend({ message: 'x', terminalMode: 'test' }, 500), 'http://b')).json(), { mode: 'unknown' });
  const down = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
  assert.deepEqual(await (await terminalModeResponse('tok', down, 'http://b')).json(), { mode: 'unknown' });
});

// ---------------------------------------------------------------- the switch and the terminals

test('T5 what stops the switch: no key on the server first, then no customer code; null when it can go on', () => {
  assert.match(switchOnBlock({ terminalKeySet: false, terminalCustomerCode: null }) ?? '', /key is not set on the server/);
  assert.match(switchOnBlock({ terminalKeySet: true, terminalCustomerCode: null }) ?? '', /customer code/);
  assert.equal(switchOnBlock({ terminalKeySet: true, terminalCustomerCode: 'CUS_a' }), null);
});

test('T6 the settings page: its own tab and forms; shows the mode and whether a key is set, and never offers a field for a key or the mode', () => {
  assert.match(code('app/(portal)/settings/layout.tsx'), /\/settings\/terminal'/);
  const form = code('app/(portal)/settings/terminal/terminal-form.tsx');
  assert.match(form, /terminalMode === 'live'/);
  assert.match(form, /terminalKeySet/);
  const names = [...form.matchAll(/name="(\w+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(names, ['enabled', 'terminalCustomerCode'], 'the only things this page can send');
  // The general settings form never sends the switch by the way.
  assert.doesNotMatch(code('app/(portal)/settings/settings-form.tsx'), /terminal(PaymentsEnabled|CustomerCode)/);
});

test('T7 the writes: the switch sends only the switch, the code only the code, a booth only its terminal; empty is null', () => {
  const actions = code('lib/terminal-actions.ts');
  assert.match(actions, /^\s*'use server';/);
  assert.match(actions, /body: \{ terminalPaymentsEnabled: enabled === 'on' \}/);
  assert.match(actions, /enabled !== 'on' && enabled !== 'off'/, 'anything else is refused, not read as off or on');
  assert.match(actions, /body: \{ terminalCustomerCode: code === '' \? null : code \}/);
  assert.match(actions, /body: \{ cardTerminalId \}/);
  assert.deepEqual([...actions.matchAll(/api(?:<[^>]*>)?\(\s*[`']([^`']+)/g)].map((m) => m[1]), ['/admin/settings', '/admin/settings', '/admin/gates/${id}']);
});

test('T8 a booth\'s terminal: what Paystack calls it and its status, so a wrong id is seen at once; booths only', () => {
  assert.equal(terminalSaved('BOOTH_1', { cardTerminalId: 'T1', cardTerminalName: 'North booth', cardTerminalStatus: 'active' }), 'BOOTH_1: card terminal T1 saved. Paystack calls it "North booth", status: active. Check that this is the one at the booth.');
  assert.equal(terminalSaved('BOOTH_1', { cardTerminalId: 'T1', cardTerminalName: null, cardTerminalStatus: null }), 'BOOTH_1: card terminal T1 saved. Paystack gives it no name, status: not given. Check that this is the one at the booth.');
  assert.equal(terminalSaved('BOOTH_1', { cardTerminalId: null, cardTerminalName: null }), 'BOOTH_1 has no card terminal now.');
  const manager = code('app/(portal)/settings/locations/locations-manager.tsx');
  assert.match(manager, /kind === 'BOOTH'/);
  const g = (direction: string, isActive: boolean, cardTerminalId: string | null) => ({ direction, isActive, cardTerminalId }) as never;
  assert.equal(boothTerminalsLabel([g('BOOTH', true, 'T1'), g('BOOTH', true, null), g('BOOTH', false, 'T2'), g('ENTRY', true, null)]), '1 of 2 booths in service has a card terminal.');
  assert.equal(boothTerminalsLabel([g('BOOTH', true, null)]), 'No booth in service has a card terminal yet, so no booth is offered it.');
});

// ---------------------------------------------------------------- reports

test('T9 names: Card terminal as a method; the terminals\' Paystack business is E-Parking Solution\'s, never just "Paystack"', () => {
  assert.equal(METHOD_LABELS.TERMINAL, 'Card terminal');
  assert.equal(gatewayName('PAYSTACK_TERMINAL'), 'E-Parking Solution Paystack');
  assert.equal(gatewayName('PAYSTACK'), 'Paystack');
  assert.equal(gatewayName('MONNIFY'), 'Monnify');
  assert.match(TERMINAL_SETTLES_TO, /E-Parking Solution/);
  for (const a of ['PAYMENT_TERMINAL_RESENT', 'GATE_TERMINAL_CHANGED', 'TERMINAL_SETTINGS_CHANGED']) assert.ok(AUDIT_ACTION_LABELS[a], a);
});

test('T10 Finance and the Dashboard show the card terminal wherever they show transfers', () => {
  for (const p of ['app/(portal)/finance/page.tsx', 'app/(portal)/page.tsx', 'app/(portal)/charts.tsx']) {
    const src = code(p);
    const uses = (k: string) => [...src.matchAll(new RegExp(`\\.${k}\\.(kobo|count)`, 'g'))].length;
    assert.ok(uses('transfer') > 0, p);
    assert.equal(uses('terminal'), uses('transfer'), `${p}: every transfer figure has its card terminal figure beside it`);
  }
  assert.match(code('app/(portal)/finance/page.tsx'), /TERMINAL_SETTLES_TO/);
  assert.match(code('app/(portal)/transactions/page.tsx'), /value: 'TERMINAL', label: 'Card terminal'/);
});

test('T11 a terminal payment\'s story, in order; "cancel anyway" says the customer may have paid', () => {
  const at = (m: string) => `2026-12-23T09:${m}:00.000Z`;
  const base = { status: 'ABANDONED', cancelledAt: null, forced: null, terminal: { terminalId: 'T1', mode: 'test', lastSentAt: at('02'), deliveredAt: at('03'), sendAgainAt: [at('02')] } };
  assert.deepEqual(terminalStory(base), [
    'Terminal T1 (TEST)',
    'sent again 23 Dec 2026, 10:02',
    'reached the terminal 23 Dec 2026, 10:03',
  ]);
  assert.deepEqual(terminalStory({ ...base, terminal: { ...base.terminal, mode: 'live', lastSentAt: null, deliveredAt: null, sendAgainAt: [] } }), [
    'Terminal T1 (LIVE)', 'never sent to the terminal',
  ]);
  assert.equal(terminalStory({ ...base, cancelledAt: at('05'), forced: false }).at(-1), 'cancelled at the booth 23 Dec 2026, 10:05: Paystack said it was not paid');
  assert.equal(
    terminalStory({ ...base, cancelledAt: at('05'), forced: true }).at(-1),
    'CANCELLED ANYWAY 23 Dec 2026, 10:05: Paystack or the terminal did not answer. The customer may have paid: it is checked for 24 hours after the start',
  );
  assert.equal(terminalStory({ ...base, status: 'DUPLICATE', cancelledAt: at('05'), forced: true }).at(-1), 'CANCELLED ANYWAY 23 Dec 2026, 10:05: Paystack or the terminal did not answer. The customer had paid');
  assert.deepEqual(terminalStory({ ...base, terminal: null }), []);
});

test('T12 the portal only shows terminal payments: no Send again or Cancel for an admin, and none of Paystack\'s identifiers', () => {
  const all = ['app/(portal)/transactions/[id]/page.tsx', 'app/(portal)/finance/page.tsx', 'lib/terminal-actions.ts', 'lib/terminal-types.ts', 'lib/reports-types.ts'].map(code).join('\n');
  assert.doesNotMatch(all, /\/payments\/|terminal\/resend/);
  assert.doesNotMatch(all, /offlineRef|requestCode|gatewayReference/i);
});
