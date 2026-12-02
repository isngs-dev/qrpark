import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterTerminalReport } from './terminal-seam';

/** PAY-2, the Way B seam: a terminal's own result is never proof of payment. */

test('whatever a terminal reports, the only consequence is a verify of OUR reference with the gateway', () => {
  for (const terminalSays of ['approved', 'APPROVED 00', 'declined', 'paid', '', 'success: true']) {
    const next = afterTerminalReport({ reference: 'QRP_0123456789abcdef01234567', terminalSays });
    assert.deepEqual(next, { action: 'verify', reference: 'QRP_0123456789abcdef01234567' }, terminalSays);
  }
});

test('the seam returns no outcome a caller could turn into PAID', () => {
  const next = afterTerminalReport({ reference: 'QRP_x', terminalSays: 'approved' }) as Record<string, unknown>;
  assert.deepEqual(Object.keys(next).sort(), ['action', 'reference']);
  assert.ok(!('paid' in next) && !('status' in next) && !('outcome' in next));
});
