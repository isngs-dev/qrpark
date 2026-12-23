import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

/**
 * Test keys only until go-live: the backend refuses to start with any
 * PAYSTACK_SECRET_KEY but sk_test_... Its own file, so the keys set here
 * cannot leak.
 */

for (const prefix of ['sk_live_', 'rk_live_', 'rk_test_', 'something_else_']) {
  test(`a ${prefix} key in PAYSTACK_SECRET_KEY stops the backend from starting`, async () => {
    process.env.JWT_SECRET ??= randomBytes(32).toString('hex');
    process.env.DISABLE_JOBS = '1';
    process.env.PAYSTACK_SECRET_KEY = `${prefix}not_a_real_key_0000000000`;

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('../app.module');

    await assert.rejects(
      NestFactory.create(AppModule, { logger: false, abortOnError: false }),
      (error: Error) => /not a Paystack TEST secret key/.test(error.message) && !error.message.includes('not_a_real_key'),
    );
  });
}
