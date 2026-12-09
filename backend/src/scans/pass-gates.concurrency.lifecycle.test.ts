import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { bootTestApp, type TestApp, type TestUser } from '../test-support/app';
import { addOperator } from '../test-support/scans';
import { importedPass, visits } from '../test-support/passes';

/**
 * PASS-3: pass gates under real concurrency, over HTTP: N requests for ONE
 * sticker sent at once from N different operators, ROUNDS rounds each.
 *
 *   entry, N at once            exactly one PASS_IN, every other PASS_INSIDE; one open visit
 *   exit with an open visit     exactly one PASS_OUT; every other DUPLICATE_EXIT; all let out
 *   exit with no open visit     exactly one NO_OPEN_ENTRY; every other DUPLICATE_EXIT
 */

const ROUNDS = 20;
let t: TestApp;
const entries: TestUser[] = [];
const exits: TestUser[] = [];

before(async () => {
  t = await bootTestApp();
  for (let i = 0; i < 5; i++) {
    entries.push(await addOperator(t, `entry.race${i}`, 'ENTRY_OPERATOR', t.entryGateId));
    exits.push(await addOperator(t, `exit.race${i}`, 'EXIT_OPERATOR', t.exitGateId));
  }
});
after(() => t?.close());

type Answer = { status: number; body: { result: string; flag?: string } };

async function burst(route: 'entry' | 'exit', users: TestUser[], token: string): Promise<Answer[]> {
  const auth = await Promise.all(users.map((u) => t.accessToken(u.id)));
  return Promise.all(
    users.map((_u, i) =>
      fetch(`${t.url}/scans/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${auth[i]}`, 'x-device-id': `race-${i}` },
        body: JSON.stringify({ token }),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as Answer['body'] })),
    ),
  );
}

const label = (a: Answer) => `${a.status}:${a.body.result}${a.body.flag ? `/${a.body.flag}` : ''}`;

for (const n of [2, 5]) {
  test(`entry: ${n} entry devices scan one sticker at once: exactly one PASS_IN, one open visit (${ROUNDS} rounds)`, async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const p = await importedPass(t, [{ start: -5, end: 20 }]);
      const got = (await burst('entry', entries.slice(0, n), p.token)).map(label).sort();
      assert.deepEqual(got, [...Array(n - 1).fill('200:PASS_INSIDE'), '200:PASS_IN'].sort(), `round ${round}: ${got.join(', ')}`);
      const rows = await visits(t, p.passId);
      assert.equal(rows.length, 1, `round ${round}: ${rows.length} visits`);
      assert.equal(rows[0].exitedAt, null);
      assert.equal(await t.prisma.scanEvent.count({ where: { passId: p.passId } }), n, `round ${round}: scan records`);
    }
  });

  test(`exit with an open visit: ${n} exit devices at once: one PASS_OUT, the rest DUPLICATE_EXIT, nobody trapped (${ROUNDS} rounds)`, async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const p = await importedPass(t, [{ start: -5, end: 20 }]);
      const inside = await burst('entry', entries.slice(0, 1), p.token);
      assert.equal(inside[0].body.result, 'PASS_IN');
      const got = (await burst('exit', exits.slice(0, n), p.token)).map(label).sort();
      assert.deepEqual(got, [...Array(n - 1).fill('200:PASS_OUT_FLAGGED/DUPLICATE_EXIT'), '200:PASS_OUT'].sort(), `round ${round}: ${got.join(', ')}`);
      const rows = await visits(t, p.passId);
      const closed = rows.filter((r) => r.enteredAt !== null);
      assert.equal(closed.length, 1);
      assert.notEqual(closed[0].exitedAt, null);
      assert.equal(rows.filter((r) => r.unmatchedExit === 'DUPLICATE_EXIT').length, n - 1);
    }
  });

  test(`exit with NO open visit: ${n} exit devices at once: one NO_OPEN_ENTRY, the rest DUPLICATE_EXIT (${ROUNDS} rounds)`, async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const p = await importedPass(t, [{ start: -5, end: 20 }]);
      const got = (await burst('exit', exits.slice(0, n), p.token)).map(label).sort();
      assert.deepEqual(
        got,
        [...Array(n - 1).fill('200:PASS_OUT_FLAGGED/DUPLICATE_EXIT'), '200:PASS_OUT_FLAGGED/NO_OPEN_ENTRY'].sort(),
        `round ${round}: ${got.join(', ')}`,
      );
    }
  });
}
