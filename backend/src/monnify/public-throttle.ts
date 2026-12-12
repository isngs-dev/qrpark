import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { RedisService } from '../redis.service';

/**
 * PAY-2 (condition E): limits for the public Monnify routes, per client
 * address, in Redis so every backend process shares them. Pattern from
 * auth/login-throttle-redis.ts (one atomic Lua script). Written new.
 *
 * Fail closed: if Redis cannot be reached, the request is not allowed.
 */

/** Requests per address per minute. */
// PASS-2: the public pay page's two calls (POST /pass-pay/view, /pass-pay/checkout).
// PASS-2b: SendGrid's signed event webhook, limited like Monnify's.
export const PUBLIC_LIMITS = { return: 30, webhook: 120, 'pay-view': 20, 'pay-checkout': 6, 'sendgrid-events': 120 } as const;
const WINDOW_MS = 60_000;
/** How long a queued verify for one reference blocks another. */
export const VERIFY_DEDUPE_MS = 60_000;

const HIT = `
local c = redis.call('INCR', KEYS[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return c
`;

@Injectable()
export class PublicThrottle {
  constructor(private readonly redis: RedisService) {}

  /** True when this address may make one more [route] request now. */
  async allow(route: keyof typeof PUBLIC_LIMITS, address: string): Promise<boolean> {
    // PASS-2: the pay page's limits keep their own prefix, apart from PAY-2's return and webhook limits.
    const prefix =
      route === 'pay-view' || route === 'pay-checkout' ? 'pass-pay:throttle' : route === 'sendgrid-events' ? 'mail:throttle' : 'pay2:throttle';
    const key = `${prefix}:${route}:${createHash('sha256').update(address).digest('hex').slice(0, 32)}`;
    try {
      const count = Number(await this.redis.connection().eval(HIT, 1, key, WINDOW_MS));
      return count <= PUBLIC_LIMITS[route];
    } catch {
      return false;
    }
  }

  /**
   * True the first time within VERIFY_DEDUPE_MS for this reference: only then
   * is a verify queued. Fail closed: no Redis, no verify (the delayed checks
   * and the sweep still run).
   */
  async firstVerify(reference: string): Promise<boolean> {
    try {
      return (await this.redis.connection().set(`pay2:verify-once:${reference}`, '1', 'PX', VERIFY_DEDUPE_MS, 'NX')) === 'OK';
    } catch {
      return false;
    }
  }
}
