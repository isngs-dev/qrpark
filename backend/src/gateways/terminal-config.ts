import type { TerminalMode } from '../paystack/terminal-verdicts';

/**
 * TERM-1: the card terminal's own key and mode, checked once when the server
 * starts; any problem stops it. Written new. A message names the variable,
 * never the value.
 *
 *   PAYSTACK_TERMINAL_MODE   test (default) or live; anything else: refused
 *   PAYSTACK_TERMINAL_KEY    a RESTRICTED key of the business that owns the
 *                            terminals (E-Parking Solution)
 *       mode test:  empty, or rk_test_...
 *       mode live:  rk_live_..., and nothing else (not even empty)
 *   A full secret key (sk_...) or a key of the other mode: refused.
 *
 * So going live takes two deliberate changes on the server, and then the
 * admin's switch. PAYSTACK_SECRET_KEY (Pay online) is another business's key
 * with its own rule (paystack/verdicts.ts).
 */
export function terminalModeSetting(value: string | undefined): TerminalMode {
  const mode = (value ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'test') return 'test';
  if (mode === 'live') return 'live';
  throw new Error('PAYSTACK_TERMINAL_MODE must be "test" or "live".');
}

export function assertTerminalConfig(env: NodeJS.ProcessEnv): void {
  const mode = terminalModeSetting(env.PAYSTACK_TERMINAL_MODE);
  const key = env.PAYSTACK_TERMINAL_KEY?.trim() ?? '';
  if (mode === 'test' && key !== '' && !/^rk_test_\S+$/.test(key)) {
    throw new Error('PAYSTACK_TERMINAL_KEY is not a RESTRICTED TEST key (rk_test_...), and PAYSTACK_TERMINAL_MODE is test. The api does not start with any other key.');
  }
  if (mode === 'live' && !/^rk_live_\S+$/.test(key)) {
    throw new Error('PAYSTACK_TERMINAL_MODE is live: PAYSTACK_TERMINAL_KEY must be a RESTRICTED LIVE key (rk_live_...). The api does not start with any other key, or with none.');
  }
}

/**
 * The owner's rule O3: while the terminal is live, a Pay online in TEST mode
 * is refused, for tickets and passes: a Paystack test card would otherwise
 * open the exit for free. Pay online can only be in test mode today (the
 * server starts with test and sandbox keys only), so this is "while the
 * terminal is live". When Pay online gets live keys, compare the modes here.
 */
export function onlineRefusedWhileLive(env: NodeJS.ProcessEnv): string | null {
  return terminalModeSetting(env.PAYSTACK_TERMINAL_MODE) === 'live'
    ? 'Pay online is in test mode while the card terminal takes real money, so it is refused. Use the card terminal or cash.'
    : null;
}
