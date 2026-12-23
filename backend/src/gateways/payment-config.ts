import { paymentProviderSetting } from './payment-gateway';
import { assertNotLiveMonnifyKey, isSandboxApiKey } from '../monnify/verdicts';

/**
 * PAY-2: checked once, when the server starts; any problem stops it. Written
 * new. Only variable NAMES appear in a message, never a value.
 *
 *   PAYMENT_PROVIDER     paystack (default) or monnify; anything else: refused
 *   MONNIFY_API_KEY      if set at all, a sandbox key (MK_TEST_); MK_PROD_ or
 *                        anything else: refused, whatever the provider
 *   monnify chosen       MONNIFY_API_KEY, MONNIFY_SECRET_KEY,
 *                        MONNIFY_CONTRACT_CODE and an https MONNIFY_REDIRECT_URL
 *                        must all be set
 *
 * Paystack's own live-key refusal (paystack/verdicts.ts, assertPaystackTestKey) is
 * unchanged and still runs.
 */
export function assertPaymentConfig(env: NodeJS.ProcessEnv): void {
  const provider = paymentProviderSetting(env.PAYMENT_PROVIDER);
  assertNotLiveMonnifyKey(env.MONNIFY_API_KEY);
  if (provider !== 'MONNIFY') return;
  const missing = ['MONNIFY_API_KEY', 'MONNIFY_SECRET_KEY', 'MONNIFY_CONTRACT_CODE', 'MONNIFY_REDIRECT_URL'].filter(
    (name) => !env[name]?.trim(),
  );
  if (missing.length > 0) throw new Error(`PAYMENT_PROVIDER=monnify needs ${missing.join(', ')}.`);
  if (!isSandboxApiKey(env.MONNIFY_API_KEY)) throw new Error('MONNIFY_API_KEY is not a sandbox key (it must start MK_TEST_).');
  if (!/^https:\/\/[^\s/?#@]+\//.test(env.MONNIFY_REDIRECT_URL!.trim())) {
    throw new Error('MONNIFY_REDIRECT_URL must be an https address on our own host (.../monnify/return).');
  }
}
