import type { ConnectionOptions } from 'bullmq';

/**
 * BullMQ's connection, from REDIS_URL. Moved here unchanged from
 * ReconciliationService (PASS-2b: the "mail" queue uses it too).
 */
export function redisConnection(): ConnectionOptions {
  const url = new URL(process.env.REDIS_URL ?? 'redis://localhost:6380');
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
    // BullMQ workers require this.
    maxRetriesPerRequest: null,
  };
}
