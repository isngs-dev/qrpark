/**
 * PAY-2: the seam for a LATER in-person card payment on a terminal (for
 * example Moniepoint PaaP, "Way B": the customer taps or inserts the card on
 * the terminal). Interface and rule only; no terminal code and no SDK here.
 * Written new.
 *
 * THE RULE: the terminal's own result is never proof of payment. Whatever the
 * terminal reports - approved, declined, a receipt, a code - the server asks
 * the payment's own gateway about OUR reference, and only that answer can move
 * the payment (SettlementService.verifyAndApply, as for every card payment).
 */

/** What a terminal may report. Recorded at most; never trusted. */
export interface TerminalReport {
  /** Our own payment reference, which the server gave the terminal. */
  reference: string;
  /** The terminal's own words ("approved", "declined", ...). Never read for the outcome. */
  terminalSays: string;
}

/** A later terminal adapter implements this: start a card payment on the terminal for OUR reference and amount. */
export interface TerminalCardPayment {
  /** Asks the terminal to take [amountKobo] for [reference]. The server set both. */
  start(request: { reference: string; amountKobo: number }): Promise<void>;
}

/**
 * The only thing a terminal report may cause: a verify of our reference with
 * the gateway. It returns no outcome, so no caller can turn a terminal's
 * "approved" into PAID.
 */
export function afterTerminalReport(report: TerminalReport): { action: 'verify'; reference: string } {
  return { action: 'verify', reference: report.reference };
}
