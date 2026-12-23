import { lagosTime, type Gate, type Settings } from './config-types.ts';
import type { TxPayment } from './reports-types.ts';

/**
 * TERM-1: the card terminal in the portal, pure rules and words. Written new;
 * tests/terminal.test.ts. The backend decides everything: the mode comes from
 * its environment, and it refuses a switch or a terminal it cannot accept.
 */

/** unknown: the backend did not say. It is never treated as "test". */
export type LiveState = 'live' | 'test' | 'unknown';

export function liveState(mode: unknown): LiveState {
  return mode === 'live' || mode === 'test' ? mode : 'unknown';
}

/** The bar after a check: one with no answer never takes a LIVE bar away. */
export function keepLive(shown: LiveState, answered: LiveState): LiveState {
  return answered === 'unknown' && shown === 'live' ? 'live' : answered;
}

export const TERMINAL_SETTLES_TO =
  "Card terminal money settles to E-Parking Solution's Paystack account, not to the account of Pay online. Refunds of it are made in E-Parking Solution's dashboard.";

/** Why the switch cannot go on now, or null. The backend checks the same again. */
export function switchOnBlock(s: Pick<Settings, 'terminalKeySet' | 'terminalCustomerCode'>): string | null {
  if (!s.terminalKeySet) return 'It cannot be switched on: the card terminal key is not set on the server.';
  if (!s.terminalCustomerCode) return 'It cannot be switched on: save the Paystack customer code below first.';
  return null;
}

/** What the admin reads after setting a booth's terminal: Paystack's own name and status for it. */
export function terminalSaved(booth: string, g: { cardTerminalId: string | null; cardTerminalName: string | null; cardTerminalStatus?: string | null }): string {
  if (g.cardTerminalId === null) return `${booth} has no card terminal now.`;
  const name = g.cardTerminalName ? `Paystack calls it "${g.cardTerminalName}"` : 'Paystack gives it no name';
  return `${booth}: card terminal ${g.cardTerminalId} saved. ${name}, status: ${g.cardTerminalStatus ?? 'not given'}. Check that this is the one at the booth.`;
}

export function boothTerminalsLabel(gates: Gate[]): string {
  const booths = gates.filter((g) => g.direction === 'BOOTH' && g.isActive);
  const withOne = booths.filter((g) => g.cardTerminalId !== null).length;
  if (withOne === 0) return 'No booth in service has a card terminal yet, so no booth is offered it.';
  return `${withOne} of ${booths.length} booths in service ${withOne === 1 ? 'has' : 'have'} a card terminal.`;
}

/** What happened to a terminal payment, one line each, in order. Empty for any other payment. */
export function terminalStory(p: Pick<TxPayment, 'status' | 'cancelledAt' | 'forced' | 'terminal'>): string[] {
  const t = p.terminal;
  if (!t) return [];
  const lines = [`Terminal ${t.terminalId} (${t.mode.toUpperCase()})`];
  if (!t.lastSentAt) lines.push('never sent to the terminal');
  for (const at of t.sendAgainAt) lines.push(`sent again ${lagosTime(at)}`);
  if (t.deliveredAt) lines.push(`reached the terminal ${lagosTime(t.deliveredAt)}`);
  if (p.cancelledAt && p.forced) {
    const paid = p.status === 'SUCCESS' || p.status === 'DUPLICATE';
    lines.push(
      `CANCELLED ANYWAY ${lagosTime(p.cancelledAt)}: Paystack or the terminal did not answer. ` +
        (paid ? 'The customer had paid' : 'The customer may have paid: it is checked for 24 hours after the start'),
    );
  } else if (p.cancelledAt) {
    lines.push(`cancelled at the booth ${lagosTime(p.cancelledAt)}${t.lastSentAt ? ': Paystack said it was not paid' : ''}`);
  }
  return lines;
}
