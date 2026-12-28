import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { UserRole } from '@prisma/client';
import { bootTestApp, call, type TestApp } from '../test-support/app';

/**
 * Route coverage: every route the app maps is listed here with who may call
 * it, and every route is called with no token and as each role.
 *
 * Adding a route without adding it here fails the first test. Removing a
 * @Roles() or the global guard fails the second. This is the access-control
 * contract; docs/api.md says the same in prose.
 */

// SIGNED: public to the auth guard, but the Paystack signature is checked:
// without one it is 401 whoever calls, with or without a token.
type Access = 'PUBLIC' | 'SIGNED' | UserRole[];

const ANY: UserRole[] = ['ADMIN', 'ENTRY_OPERATOR', 'PAYMENT_OPERATOR', 'EXIT_OPERATOR'];
const ADMIN: UserRole[] = ['ADMIN'];
const ENTRY: UserRole[] = ['ENTRY_OPERATOR'];
const EXIT: UserRole[] = ['EXIT_OPERATOR'];
const PAYMENT: UserRole[] = ['PAYMENT_OPERATOR'];
const ENTRY_AND_PAYMENT: UserRole[] = ['ENTRY_OPERATOR', 'PAYMENT_OPERATOR'];
const OPERATORS: UserRole[] = ['ENTRY_OPERATOR', 'PAYMENT_OPERATOR', 'EXIT_OPERATOR'];

const ROUTES: Record<string, Access> = {
  'GET /health': 'PUBLIC',
  'POST /auth/login': 'PUBLIC',
  'POST /auth/refresh': 'PUBLIC',
  'POST /auth/logout': ANY,

  'GET /admin/categories': ADMIN,
  'POST /admin/categories': ADMIN,
  'PATCH /admin/categories/:id': ADMIN,

  'GET /admin/settings': ADMIN,
  'PATCH /admin/settings': ADMIN,

  'GET /admin/gates': ADMIN,
  'POST /admin/gates': ADMIN,
  'PATCH /admin/gates/:id': ADMIN,

  'GET /admin/users': ADMIN,
  'GET /admin/users/:id': ADMIN,
  'POST /admin/users': ADMIN,
  'PATCH /admin/users/:id': ADMIN,
  'DELETE /admin/users/:id': ADMIN,
  'POST /admin/users/:id/password': ADMIN,
  'GET /admin/reports/dashboard': ADMIN,
  'GET /admin/reports/transactions': ADMIN,
  'GET /admin/reports/transactions/:id': ADMIN,
  'GET /admin/reports/incomplete': ADMIN,
  'GET /admin/reports/finance': ADMIN,
  'GET /admin/audit': ADMIN,
  // TRANSFER-1: payments needing attention, and the "handled off-system" mark.
  'GET /admin/payments/attention': ADMIN,
  'POST /admin/payments/:id/attention-handled': ADMIN,
  // PASS-1: customer categories, receipts and passes, in the Admin Portal only.
  'GET /admin/customer-categories': ADMIN,
  'POST /admin/customer-categories': ADMIN,
  'PATCH /admin/customer-categories/:id': ADMIN,
  'POST /admin/pass-receipts': ADMIN,
  'GET /admin/passes': ADMIN,
  'POST /admin/passes': ADMIN,
  'GET /admin/passes/:id': ADMIN,
  'GET /admin/passes/:id/receipt': ADMIN,
  'POST /admin/passes/:id/renewals': ADMIN,
  'PATCH /admin/passes/:id/periods/:periodId': ADMIN,
  'POST /admin/passes/:id/periods/:periodId/cash': ADMIN,
  'POST /admin/passes/:id/cancel': ADMIN,
  // PASS-2: the payment link (send, send a new one, revoke), in the Admin Portal only.
  'POST /admin/passes/:id/periods/:periodId/link': ADMIN,
  'POST /admin/passes/:id/periods/:periodId/link/revoke': ADMIN,
  // PASS-2b: send the receipt email again; SendGrid's signed events (refused without a valid signature).
  'POST /admin/passes/:id/periods/:periodId/receipt-email': ADMIN,
  // PASS-2c: pay at the desk, check now, stop a checkout; the admin's test email.
  'POST /admin/passes/:id/periods/:periodId/pay-now': ADMIN,
  'POST /admin/passes/:id/periods/:periodId/check-payment': ADMIN,
  'POST /admin/passes/:id/periods/:periodId/checkout/stop': ADMIN,
  'GET /admin/mail/test': ADMIN,
  'POST /admin/mail/test': ADMIN,
  'POST /sendgrid/events': 'SIGNED',
  // PASS-3: pass visits, and the gates for the PASS-3 app.
  'GET /admin/pass-visits': ADMIN,
  'POST /admin/pass-visits/:id/close': ADMIN,
  // TOUT-1: Cash (Tout), ADMIN only.
  'GET /admin/tout': ADMIN,
  'GET /admin/tout/batches': ADMIN,
  'GET /admin/tout/days': ADMIN,
  'GET /admin/tout/day': ADMIN,
  'GET /admin/tout/months': ADMIN,
  'PATCH /admin/tout/settings': ADMIN,
  'POST /admin/tout/batches': ADMIN,
  'PATCH /admin/tout/batches/:seq': ADMIN,
  'POST /admin/tout/batches/:seq/handed-over': ADMIN,
  'POST /admin/tout/batches/:seq/handed-over/undo': ADMIN,
  'POST /admin/passes/:id/sticker': ADMIN,

  'GET /categories': ENTRY,
  'POST /tickets': ENTRY,
  'GET /tickets/recent': ENTRY,
  'GET /tickets/lookup': ENTRY_AND_PAYMENT,
  'POST /tickets/reprint': ENTRY,
  'POST /payments/cash': PAYMENT,
  'POST /payments/card': PAYMENT,
  // TERM-1: card on terminal.
  'POST /payments/terminal': PAYMENT,
  'GET /payments/options': PAYMENT,
  'POST /payments/:id/terminal/resend': PAYMENT,
  // TERM-2: back in the booth app; asks Paystack, at most once in 5 seconds.
  'POST /payments/:id/terminal/check': PAYMENT,
  'GET /payments/:id': PAYMENT,
  'POST /payments/:id/cancel': PAYMENT,
  'POST /paystack/webhook': 'SIGNED',
  // PAY-2: Monnify's return page (a static page; at most asks for a verify)
  // and its webhook (refused without a valid monnify-signature).
  'GET /monnify/return': 'PUBLIC',
  'POST /monnify/webhook': 'SIGNED',
  // PASS-2: the public pay page (static) and its two calls; the token is the only credential.
  'GET /pay': 'PUBLIC',
  'GET /pay.js': 'PUBLIC',
  'GET /pay.css': 'PUBLIC',
  'POST /pass-pay/view': 'PUBLIC',
  'POST /pass-pay/checkout': 'PUBLIC',
  'POST /tickets/validate': EXIT,
  'POST /tickets/check': OPERATORS,
  'POST /scans/entry': ENTRY,
  'POST /scans/exit': EXIT,
  'POST /scans/check': OPERATORS,
};

let t: TestApp;
before(async () => {
  t = await bootTestApp();
});
after(() => t?.close());

type RouterStack = Array<{ route?: { path: string; methods: Record<string, boolean> } }>;

/**
 * The routes Express actually maps. Express 5 (NestJS 11, Hardening H2) keeps
 * the router at app.router; Express 4 had app._router. No router found is a
 * failure, never an empty list (the old `?? []` hid exactly that).
 */
function mappedRoutes(): string[] {
  const server = t.app.getHttpAdapter().getInstance() as { router?: { stack: RouterStack }; _router?: { stack: RouterStack } };
  const stack = server.router?.stack ?? server._router?.stack;
  assert.ok(stack && stack.length > 0, 'the Express router (app.router) was not found');
  return stack
    .filter((layer) => layer.route)
    .flatMap((layer) =>
      Object.keys(layer.route!.methods).map((m) => `${m.toUpperCase()} ${layer.route!.path}`),
    );
}

test('route coverage: the app maps exactly the routes in the access table', () => {
  const mapped = mappedRoutes().sort();
  const listed = Object.keys(ROUTES).sort();
  assert.deepEqual(mapped, listed);
});

/** Empty bodies: an allowed caller gets past the guard and stops at validation, writing nothing. */
function concrete(route: string): { method: string; path: string } {
  const [method, path] = route.split(' ');
  return { method, path: path.replace(':id', randomUUID()) };
}

const BY_ROLE: Record<UserRole, 'admin' | 'entry' | 'booth' | 'exit'> = {
  ADMIN: 'admin',
  ENTRY_OPERATOR: 'entry',
  PAYMENT_OPERATOR: 'booth',
  EXIT_OPERATOR: 'exit',
};

test('route coverage: no token is 401 on every non-public route; public routes never ask for one', async () => {
  for (const [route, access] of Object.entries(ROUTES)) {
    const { method, path } = concrete(route);
    const res = await call(t, method, path, { body: method === 'GET' ? undefined : {} });
    if (access === 'PUBLIC') {
      assert.notEqual(res.status, 401, `${route} is public but answered 401`);
      assert.notEqual(res.status, 403, `${route} is public but answered 403`);
    } else if (access === 'SIGNED') {
      assert.equal(res.status, 401, `${route} without a signature answered ${res.status}`);
      assert.match(JSON.stringify(res.body), /signature/i, `${route} answered 401 for a reason other than the signature`);
    } else {
      assert.equal(res.status, 401, `${route} without a token answered ${res.status}`);
    }
  }
});

test('route coverage: each role is refused (403) where not listed and let through where listed', async () => {
  for (const [route, access] of Object.entries(ROUTES)) {
    if (access === 'PUBLIC') continue;
    for (const role of ANY) {
      if (access === 'SIGNED') {
        // A token changes nothing: an unsigned webhook is 401 for everyone.
        const { method, path } = concrete(route);
        const res = await call(t, method, path, { token: await t.accessToken(t.users[BY_ROLE[role]].id), body: {} });
        assert.equal(res.status, 401, `${role} with a token got ${res.status} from the unsigned ${route}`);
        continue;
      }
      const user = t.users[BY_ROLE[role]];
      // Minted at the user's current token_version, so a logout earlier in
      // the loop cannot make a later call look refused.
      const token = await t.accessToken(user.id);
      const { method, path } = concrete(route);
      const res = await call(t, method, path, { token, body: method === 'GET' ? undefined : {} });

      if (access.includes(role)) {
        assert.ok(
          res.status !== 401 && res.status !== 403,
          `${role} should pass the guard on ${route}, got ${res.status} ${JSON.stringify(res.body)}`,
        );
      } else {
        assert.equal(res.status, 403, `${role} on ${route} answered ${res.status}, expected 403`);
      }
    }
  }
});
