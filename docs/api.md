# API

**Living document.** Every endpoint, with its request and response. Update it
in the same commit as any endpoint change. If it and the code disagree, say
which is wrong.

Created: Sprint 1. Last change: Hardening H1 (the sign-in throttle: 429 on `POST /auth/login`, `LOGIN_THROTTLED`). Before that, Sprint 5a-fix (the admin reports show our payment reference, T10). Before that, Sprint 5a (the admin reports and the audit view, read-only). Before that, Sprint 4b (`POST /payments/:id/cancel`), and Sprint R (the booth flow: tickets at entry, cash and card at the booth, exit requires PAID). The access column is enforced by the global guard and
pinned by `backend/src/auth/routes.lifecycle.test.ts`, which fails if a route
is added without being listed there.

---

## Conventions

| Rule | Detail |
|---|---|
| Format | JSON in and out. `content-type: application/json` |
| Auth | `Authorization: Bearer <accessToken>` on every route that is not **public** |
| Unknown fields | Refused with 400 (not ignored) |
| Money | Integer **kobo**, as a JSON number. `"500"` (a string) and `1.5` are refused |
| Time | ISO 8601 UTC, set by the backend. The client never sends a time |
| Ids | UUIDs. A malformed id in a path is 400; an id from another site or none is 404 |
| Errors | Nest's shape: `{ "statusCode": 400, "message": "...", "error": "Bad Request" }`. `message` may be an array for validation errors |

### Status codes

| Code | Meaning |
|---|---|
| 401 | No token, a bad or expired token, a refresh token used as an access token, or a session that has ended (logout, deactivation, deletion, role/gate change, password reset) |
| 403 | Signed in, but the role may not call this route |
| 409 | A unique value is taken (category code, location code, username), an idempotency key reused, or the booth refusing a ticket (expired, paid, used, card payment in progress) |

### Sessions

- Access token: 15 minutes. Refresh token: 7 days. Both HS256 JWTs, issuer `qrpark`.
- Every request re-reads the user. A deactivated or deleted user, or a token
  from before the user's last logout, role change, location change or password
  reset, is 401 at once.
- The role checked is the one in the database, never the one in the token.

---

## Access

| Route | Public | ADMIN | ENTRY_OPERATOR | PAYMENT_OPERATOR | EXIT_OPERATOR |
|---|---|---|---|---|---|
| `GET /health` | yes | | | | |
| `POST /auth/login` | yes | | | | |
| `POST /auth/refresh` | yes | | | | |
| `POST /auth/logout` | | yes | yes | yes | yes |
| `GET /admin/categories` | | yes | | | |
| `POST /admin/categories` | | yes | | | |
| `PATCH /admin/categories/:id` | | yes | | | |
| `GET /admin/settings` | | yes | | | |
| `PATCH /admin/settings` | | yes | | | |
| `GET /admin/gates` | | yes | | | |
| `POST /admin/gates` | | yes | | | |
| `PATCH /admin/gates/:id` | | yes | | | |
| `GET /admin/users` | | yes | | | |
| `GET /admin/users/:id` | | yes | | | |
| `POST /admin/users` | | yes | | | |
| `PATCH /admin/users/:id` | | yes | | | |
| `DELETE /admin/users/:id` | | yes | | | |
| `POST /admin/users/:id/password` | | yes | | | |
| `GET /categories` | | | yes | | |
| `POST /tickets` | | | yes | | |
| `GET /tickets/recent` | | | yes (own) | | |
| `GET /tickets/lookup` | | | yes | yes | |
| `POST /tickets/reprint` | | | yes | | |
| `POST /payments/cash` | | | | yes | |
| `POST /payments/card` | | | | yes | |
| `POST /payments/terminal` | | | | yes | |
| `POST /payments/:id/terminal/resend` | | | | yes (own) | |
| `POST /payments/:id/terminal/check` | | | | yes (own) | |
| `GET /payments/options` | | | | yes | |
| `GET /payments/:id` | | | | yes (own) | |
| `POST /payments/:id/cancel` | | | | yes (own) | |
| `POST /paystack/webhook` | signed | | | | |
| `GET /monnify/return` | public | | | | |
| `POST /monnify/webhook` | signed | | | | |
| `POST /tickets/check` | | | yes | yes | yes |
| `POST /tickets/validate` | | | | | yes |
| `POST /scans/entry` | | | yes | | |
| `POST /scans/exit` | | | | | yes |
| `POST /scans/check` | | | yes | yes | yes |
| `GET /admin/reports/dashboard` | | yes | | | |
| `GET /admin/reports/transactions` | | yes | | | |
| `GET /admin/reports/transactions/:id` | | yes | | | |
| `GET /admin/reports/incomplete` | | yes | | | |
| `GET /admin/reports/finance` | | yes | | | |
| `GET /admin/audit` | | yes | | | |
| `GET /admin/payments/attention` | | yes | | | |
| `POST /admin/payments/:id/attention-handled` | | yes | | | |
| `GET /admin/customer-categories` | | yes | | | |
| `POST /admin/customer-categories` | | yes | | | |
| `PATCH /admin/customer-categories/:id` | | yes | | | |
| `POST /admin/pass-receipts` | | yes | | | |
| `GET /admin/passes` | | yes | | | |
| `POST /admin/passes` | | yes | | | |
| `GET /admin/passes/:id` | | yes | | | |
| `GET /admin/passes/:id/receipt` | | yes | | | |
| `POST /admin/passes/:id/renewals` | | yes | | | |
| `PATCH /admin/passes/:id/periods/:periodId` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/cash` | | yes | | | |
| `POST /admin/passes/:id/cancel` | | yes | | | |
| `POST /admin/passes/:id/sticker` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/link` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/link/revoke` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/receipt-email` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/pay-now` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/check-payment` | | yes | | | |
| `POST /admin/passes/:id/periods/:periodId/checkout/stop` | | yes | | | |
| `GET /admin/mail/test`, `POST /admin/mail/test` | | yes | | | |
| `POST /sendgrid/events` | signed | | | | |
| `GET /pay`, `GET /pay.js`, `GET /pay.css` | yes | | | | |
| `POST /pass-pay/view` | yes | | | | |
| `POST /pass-pay/checkout` | yes | | | | |
| `GET /admin/pass-visits` | | yes | | | |
| `POST /admin/pass-visits/:id/close` | | yes | | | |
| `GET /admin/tout` | | yes | | | |
| `GET /admin/tout/batches` | | yes | | | |
| `GET /admin/tout/days` | | yes | | | |
| `GET /admin/tout/day` | | yes | | | |
| `GET /admin/tout/months` | | yes | | | |
| `PATCH /admin/tout/settings` | | yes | | | |
| `POST /admin/tout/batches` | | yes | | | |
| `PATCH /admin/tout/batches/:seq` | | yes | | | |
| `POST /admin/tout/batches/:seq/handed-over` | | yes | | | |
| `POST /admin/tout/batches/:seq/handed-over/undo` | | yes | | | |

The old `POST /payments` (a payment that created the ticket) is gone since
Sprint R.

A route with no `@Roles()` is refused for every role (the guard fails closed).

**signed**: no token; the Paystack signature authenticates it. Without a valid
signature it is 401, whatever token is sent.

---

## Health

### `GET /health` (public)

Always 200 while the process is up.

```json
{ "status": "ok", "database": "up", "redis": "up", "time": "2026-11-06T05:47:21.655Z" }
```

`status` is `"degraded"` when either dependency is `"down"`.

---

## Auth

### `POST /auth/login` (public) → 200

```json
{ "username": "entry-1", "password": "..." }
```

The username is matched case-insensitively (usernames are stored lower-case).

```json
{
  "accessToken": "...",
  "refreshToken": "...",
  "user": { "id": "uuid", "username": "entry-1", "name": "Test entry operator 1", "role": "ENTRY_OPERATOR" },
  "gate": { "id": "uuid", "code": "ENTRY_1", "name": "Test entry 1", "direction": "ENTRY" },
  "site": { "code": "garki-test", "displayName": "Garki International Market (TEST)" }
}
```

`gate` is `null` for an ADMIN. The app takes its mode from `user.role` and shows `gate`.

401 `Invalid username or password` for a wrong password, an unknown username
and an inactive account alike. An unknown username is checked against a dummy
Argon2 hash, so it takes as long as a wrong password (tested).

**Throttle (Hardening H1).** Failed sign-ins are counted in a 15-minute window
from the first failure, per site:

| Count | Limit |
|---|---|
| username + client address | 5 |
| username, any address | 20 |
| client address, any username | 30 |

While any count of an attempt is at its limit the answer is **429**
`Too many sign-in attempts. Try again in N minutes.` with a `Retry-After`
header (seconds), checked **before** the password and **whatever** the
password: a right password is refused too. The answer is the same for a real
and an unknown username. A successful sign-in clears its username + address
count. Nothing is permanent: every count expires 15 minutes after its first
failure; an admin resetting the password (`POST /admin/users/:id/password`)
clears that username's counts; so does `npm run unthrottle -- <username>` on
the server. One audit row `LOGIN_THROTTLED` per block (no actor; the account
when the username is one; never the typed username, the password or the
address). The client address is `req.ip` behind exactly one trusted proxy hop, except
for a sign-in through the portal (T13): the portal sends

```
x-qrpark-client-address: <address>;<unix seconds>;<HMAC-SHA256 hex of "qrpark-login|address|seconds">
```

keyed with `QRPARK_CLIENT_ADDRESS_SECRET` (shared by the portal and the backend
only, 32+ characters). The portal takes the address from the **rightmost**
`X-Forwarded-For` entry (the one Caddy, the proxy in front, sets; Sprint 6a). The backend believes
the header only on `POST /auth/login`, only when its secret is configured, the
signature matches (constant-time) and the time is within 60 seconds; anything
else (missing, forged, expired, another secret, tampered, repeated) is ignored
and `req.ip` is used. The address is never logged or audited.
Counts live in Redis (keyed hashes, every key with a TTL); if Redis cannot be
reached the same rules run from the backend's memory (capped) and
`LOGIN_THROTTLE_DEGRADED` is logged.

### `POST /auth/refresh` (public) → 200

```json
{ "refreshToken": "..." }
```

Same response as login. 401 if the token is not a refresh token, has expired,
or the session has ended.

### `POST /auth/logout` (any signed-in role) → 204

No body. Ends **every** session of the caller: all their access and refresh
tokens are refused from now on.

---

## Admin: vehicle categories and prices

A category view:

```json
{ "id": "uuid", "code": "CAR", "name": "Car", "priceKobo": 50000, "isActive": true,
  "createdAt": "...", "updatedAt": "..." }
```

### `GET /admin/categories` → 200

All categories, active first, then by name.

### `POST /admin/categories` → 201

```json
{ "code": "CAR", "name": "Car", "priceKobo": 50000 }
```

- `code`: upper-cased; 1–32 of `A-Z 0-9 _`, starting with a letter. Never changes after creation.
- `priceKobo`: integer, 1 to 2147483647.
- 409 if the code exists. Audited: `CATEGORY_CREATED` `{ code, name, priceKobo }`.

### `PATCH /admin/categories/:id` → 200

Any of:

```json
{ "name": "Car", "priceKobo": 55000, "isActive": false }
```

- `code` is not accepted (400).
- `null` for any field is 400.
- A price change is audited as `CATEGORY_PRICE_CHANGED` `{ code, priceKobo: { from, to } }`;
  a name or active change as `CATEGORY_UPDATED` `{ code, name?: {from,to}, isActive?: {from,to} }`.
- A payment already started keeps its own price snapshot.
- 400 `Nothing to change` if nothing differs.

---

## Admin: settings

A settings view:

```json
{ "displayName": "Garki International Market (TEST)", "paymentWindowMinutes": 5,
  "receiptOrgName": null, "receiptContactLine": null, "updatedAt": "...", "paystackMode": "test" }
```

`paystackMode` is read-only (`"test"` or `"not configured"`), from the
environment. The backend refuses to start with any `PAYSTACK_SECRET_KEY` but an empty one or
a test secret key (`sk_test_`): live and restricted keys are refused.

PAY-2 adds two read-only fields, from the environment: `paymentProvider`
(`"paystack"` or `"monnify"`: the gateway for new card payments) and
`monnifyMode` (`"sandbox"` when a sandbox Monnify key is set, else
`"not configured"`). Neither is accepted on PUT.

TRANSFER-1 adds `transferWindowMinutes` (default 15): the payment window for
a Monnify payment (card or transfer); `paymentWindowMinutes` stays Paystack's.

PASS-1 adds `passMinAmountKobo` (default `null`, off): the lowest amount an
admin may type for a pass period.

TERM-1 adds `terminalPaymentsEnabled` (default `false`) and
`terminalCustomerCode` (default `null`), and two read-only fields from the
environment: `terminalMode` (`"test"` or `"live"`) and `terminalKeySet`
(boolean; never the key).

### `GET /admin/settings` → 200

### `PATCH /admin/settings` → 200

Any of:

```json
{ "displayName": "...", "paymentWindowMinutes": 5, "receiptOrgName": "...", "receiptContactLine": "..." }
```

- `displayName`: trimmed, 1–100 characters.
- There is no validity setting: a ticket is valid on its day of issue. `validityHours` is refused (400).
- `paymentWindowMinutes`: integer 1–30. How long a PENDING Paystack payment blocks its operator.
- `transferWindowMinutes` (TRANSFER-1): integer 5–40. The same for a PENDING Monnify payment (card or transfer).
- `passMinAmountKobo` (PASS-1): a whole number of kobo, 1 to 2 147 483 647, or `null` to turn the minimum off.
- `terminalPaymentsEnabled` (TERM-1): boolean. The switch for NEW card terminal payments. On is refused (409, nothing saved) without a customer code, or when the terminal key is not set on the server. Off always works; payments already sent are still settled and re-checked.
- `terminalCustomerCode` (TERM-1): Paystack's code of the walk-in customer the requests are made to (`CUS_...`), or `null`; it cannot be cleared while the switch is on (409).
- `paystackMode`, `terminalMode` and `terminalKeySet` are not accepted (400).
- `receiptOrgName` (the ticket's brand line), `receiptContactLine` (the line beneath): up to 120 characters; `null` or `""` clears.
- Audited: `SETTINGS_CHANGED` with `{ field: { from, to } }` for each field that changed. The two terminal fields are audited apart: `TERMINAL_SETTINGS_CHANGED` `{ terminalPaymentsEnabled: { from, to }, customerCodeChanged }` (not the code).

---

## Admin: locations (gates and booths)

A gate view:

```json
{ "id": "uuid", "code": "ENTRY_1", "name": "Entry 1", "direction": "ENTRY", "isActive": true,
  "cardTerminalId": null, "cardTerminalName": null, "createdAt": "...", "updatedAt": "..." }
```

`cardTerminalId` and `cardTerminalName` (TERM-1): a booth's Paystack terminal,
and the name Paystack gives it.

### `GET /admin/gates` → 200

### `POST /admin/gates` → 201

```json
{ "code": "ENTRY_1", "name": "Entry 1", "direction": "ENTRY" }
```

`direction` is the kind: `ENTRY`, `EXIT` or `BOOTH`. 409 if the code exists. Audited: `GATE_CREATED`.

### `PATCH /admin/gates/:id` → 200

```json
{ "name": "Entry one", "isActive": false }
```

`code` and `direction` are not accepted (400). Audited: `GATE_UPDATED`.

**TERM-1**: `"cardTerminalId": "..."` (1–40 of `A-Z a-z 0-9 _ -`) sets a
booth's card terminal; `null` removes it. Paystack is asked about it first and
its name is saved with it. Nothing is saved when: the location is not a BOOTH
(400), Paystack does not know the id (400), the terminal is not of the
server's mode (400), Paystack does not answer or the key is not set (503), or
another booth has it (409). Audited: `GATE_TERMINAL_CHANGED`
`{ code, terminalId: { from, to }, terminalName: { from, to } }`. This answer
also has `cardTerminalStatus`, Paystack's word for the terminal now (`active`...,
or `null`); it is not stored and no other route returns it.

---

## Admin: users

A user view (never a password or hash):

```json
{ "id": "uuid", "username": "entry-1", "name": "...", "role": "ENTRY_OPERATOR", "isActive": true,
  "gate": { "id": "uuid", "code": "ENTRY_1", "name": "...", "direction": "ENTRY" },
  "createdAt": "...", "updatedAt": "..." }
```

### `GET /admin/users` → 200 · `GET /admin/users/:id` → 200

Deleted accounts are not listed; `GET`, `PATCH` and `DELETE` of one are 404.

### `POST /admin/users` → 201

```json
{ "username": "entry-2", "name": "Entry two", "role": "ENTRY_OPERATOR", "gateId": "uuid", "password": "12+ characters" }
```

- `username`: trimmed and lower-cased; 3–32 of `a-z 0-9 . _ -`. 409 if taken.
- `password`: at least 12 characters. Hashed with Argon2id; never stored or returned otherwise.
- `role`: `ADMIN`, `ENTRY_OPERATOR`, `PAYMENT_OPERATOR` or `EXIT_OPERATOR`. One job per account.
- `gateId`: required for an operator, an in-service location of the job's kind
  (ENTRY for an `ENTRY_OPERATOR`, BOOTH for a `PAYMENT_OPERATOR`, EXIT for an
  `EXIT_OPERATOR`); absent or `null` for an `ADMIN`.
- Audited: `USER_CREATED` `{ username, role, gateCode }`.

### `PATCH /admin/users/:id` → 200

Any of:

```json
{ "name": "...", "role": "EXIT_OPERATOR", "gateId": "uuid", "isActive": false }
```

- No `username` and no `password` (400).
- The resulting role and gate must satisfy the gate rule above. Promoting to
  `ADMIN` drops the gate.
- Refused (400): an admin deactivating or demoting **themselves**, and any change
  that would leave the site with **no active admin** (safe under concurrent requests).
- A role change, gate change or deactivation **ends the user's sessions**.
- Audited: `USER_UPDATED` `{ username, name?, role?, gateCode?, isActive? }`, each `{ from, to }`.

### `DELETE /admin/users/:id` → 200

A **soft delete**: the account disappears from the list and every picker,
cannot sign in or refresh, and its sessions end at once; its username can be
reused; its history stays (tickets, payments, scans and audit rows still name
it). Returns `{ "id": "uuid", "deleted": true }`.

- Refused (400): deleting **yourself**, or the **last active admin** (safe under
  concurrent requests: the site's admin rows are locked first).
- Audited: `USER_DELETED` `{ username, role }`.

### `POST /admin/users/:id/password` → 200

```json
{ "password": "12+ characters" }
```

Returns `{ "id": "uuid", "passwordSet": true }`. Ends the user's sessions.
Audited: `USER_PASSWORD_RESET` `{ username }` (never the password).

---

## The booth flow: shared rules

Sprint R (2026-11-07). Entry creates an UNPAID ticket; the payment booth takes
cash or card; exit requires PAID (`docs/01-flow.md`).

- **Location rules** (in code; the database does not check them): a ticket is
  created only by an ENTRY_OPERATOR whose location is an in-service ENTRY gate;
  cash and card only by a PAYMENT_OPERATOR at an in-service BOOTH; validate only
  by an EXIT_OPERATOR at an in-service EXIT gate; check by each job at its own
  kind of location. Refused: 400, nothing written.
- **`X-Device-Id`** (the app's installation id, 1–64 of `A-Z a-z 0-9 _ -`) is
  required on `POST /tickets`, `POST /payments/cash`, `POST /payments/card`,
  `POST /payments/terminal`,
  `POST /tickets/validate` and `POST /tickets/check`. Missing or invalid: 400,
  nothing written, the value never echoed.
- **Idempotency keys** (16–100 of `A-Z a-z 0-9 _ -`, one per attempt, a UUID
  from the app) on `POST /tickets`, `POST /payments/cash`, `POST /payments/card`
  and `POST /payments/terminal`. The same key from the same operator for the same
  request returns the first result (200). The same key from another operator,
  or for a different request, is 409 and returns nothing of the first.
- **The token** (the QR) is returned only to the entry operator who created the
  ticket (`POST /tickets`) and on a reprint. It is never in a check, lookup,
  payment or recent-list response, never logged, never in an error message.
- **Expiry** is decided on the database clock: a ticket is valid while
  `now() < valid_until`, and `valid_until` is the start of the next Lagos day
  after it was issued. "Today's tickets" are those with
  `valid_until = lagos_day_end(now())`.
- **Malformed JSON** gets `400 The request body is not valid JSON`, which
  quotes nothing of the body.

### The ticket summary (no token)

Used by check, lookup, recent and payment responses.

```json
{ "id": "uuid", "ticketNumber": "K7MP-3QZ9", "categoryName": "Car", "feeKobo": 50000,
  "issuedAt": "...", "validUntil": "...", "state": "UNPAID",
  "paymentStatus": "UNPAID", "validationStatus": "NOT_VALIDATED",
  "paidAt": null, "paymentMethod": null }
```

`paymentMethod` is the paying payment's method: `CASH`, `CARD`, `TRANSFER`
(TRANSFER-1), `TERMINAL` (TERM-1), or null while unpaid. A payment's own `method` may also be
`ONLINE`: a Monnify payment the customer has not yet paid (card or transfer
not yet known).

`state` is one word for the screen: `UNPAID`, `PAID`, `VALIDATED` or `EXPIRED`
(not validated and past `validUntil`; paid or not).

---

## Entry (entry operators)

### `GET /categories` → 200

Active categories with the backend's price. The app shows this price; it
never computes or edits one.

```json
[{ "code": "CAR", "name": "Car", "priceKobo": 50000 }]
```

### `POST /tickets` → 201 (new) or 200 (repeat of the same key)

Header `X-Device-Id`.

```json
{ "categoryCode": "CAR", "idempotencyKey": "3f1c2a90-6b1e-4c5d-9a7e-0b2c4d6e8f10" }
```

Creates the ticket at once: UNPAID, NOT_VALIDATED, the fee snapshot from the
category's price now, `valid_until` set by the database. No price, name or
time is accepted (400 for any other field).

Response, the full ticket **with the token** (to print):

```json
{ "id": "uuid", "ticketNumber": "K7MP-3QZ9", "token": "<43 characters: the QR content>",
  "categoryCode": "CAR", "categoryName": "Car", "feeKobo": 50000,
  "issuedAt": "...", "validUntil": "...", "paymentStatus": "UNPAID", "validationStatus": "NOT_VALIDATED",
  "gate": { "code": "ENTRY_1", "name": "Entry 1" }, "operator": { "name": "..." },
  "header": { "displayName": "...", "receiptOrgName": null, "receiptContactLine": null } }
```

Errors: unknown category 404; retired 400; wrong role 403; wrong or
out-of-service location 400; idempotency key reused by another operator or for
a different category 409.

### `GET /tickets/recent` → 200

The caller's own tickets issued **today**, newest first, at most 50. Ticket
summaries (no token).

### `GET /tickets/lookup?suffix=XYZ` (ENTRY_OPERATOR, PAYMENT_OPERATOR) → 200

Customers quote the last characters of the ticket number. `suffix`: 3 or more
characters, case-insensitive, hyphen optional (`3qz9`, `P-3QZ9`). Returns
**today's** tickets whose number ends with it, newest first, at most 20, as
ticket summaries (never the token). No match, a too-short or malformed suffix:
`404 No ticket found`, the same for every miss.

### `POST /tickets/reprint` (ENTRY_OPERATOR) → 200

```json
{ "ticketId": "uuid" }
```

The same QR (the full ticket, with the token) for a ticket issued **today** and
**not validated**. Any entry operator of the site may reprint. Every miss
(unknown, malformed, another day, validated) is `404 No active ticket found`,
the same for all, and nothing is audited. Audited: `TICKET_REPRINTED` by the
reprinting operator, detail `{ ticketNumber, issuedBy: { id, username } }`.

---

## Booth (payment operators)

The payment routes (cash, card, terminal) take **either** a scanned token **or** a ticket id (after a
lookup), never both, plus an idempotency key, with the `X-Device-Id` header.
The amount is **always** the ticket's `feeKobo`; nothing about money comes
from the client.

```json
{ "token": "<scanned>", "idempotencyKey": "..." }
{ "ticketId": "uuid", "idempotencyKey": "..." }
```

Refused, **409, nothing written** (checked on the database clock, inside the
same transaction as the write):

| `message` | When |
|---|---|
| `Ticket has expired` | issued on an earlier day |
| `Ticket is already paid` | PAID |
| `Ticket has already been used` | VALIDATED |
| `A card payment for this ticket is in progress` | a PENDING card payment exists for the ticket (`pendingPaymentId` in the body) |

An unknown ticket (id or token) is 404 `No ticket found`; a token of the wrong
shape is the same 404.

### `POST /payments/cash` → 201 (new) or 200 (repeat of the same key)

Records the cash and marks the ticket PAID, in one transaction (the ticket row
is locked first, then its payments: the same order everywhere). One tap is the
confirmation; a repeated tap with the same key returns the same payment.
Audited: `PAYMENT_CASH_CONFIRMED` `{ ticketNumber, amountKobo, reference }`.

```json
{ "id": "uuid", "reference": "QRP_...", "method": "CASH", "status": "SUCCESS", "amountKobo": 50000,
  "createdAt": "...", "paidAt": "...", "authorizationUrl": null, "accessCode": null,
  "ticket": { ...the ticket summary, now PAID... } }
```

### `POST /payments/card` → 201 (new) or 200 (repeat of the same key)

The app's "Pay online" (TRANSFER-1; the route keeps its name, so apps already
installed keep working). Under `PAYMENT_PROVIDER=paystack` it is a Paystack
card checkout and the payment's `method` is `CARD`; under `monnify` it is ONE
Monnify checkout offering card and bank transfer, the customer chooses, and
the payment's `method` is `ONLINE` until Monnify confirms it (then `CARD` or
`TRANSFER`). The view also carries `attentionReason` (null, or the reason the
payment is on the attention list; it is then never paid).

Starts a Paystack checkout for the ticket's fee (the Sprint 2 flow, now against
a ticket): the per-operator Redis lock (fails closed: 503 when Redis is down),
one PENDING payment per ticket and per operator, the delayed checks.

- Another card payment PENDING for this ticket, or for this operator: 409 with
  `pendingPaymentId`. A PENDING one past the payment window is first checked
  with Paystack.
- Paystack refuses: 502 `{ message, paymentId }`, the payment ABANDONED.
  Paystack does not answer: 503 `{ message, outcome: "unknown", paymentId }`,
  the payment stays PENDING and is checked.
- Paystack not configured: 503, nothing written.
- TERM-1: while the card terminal is live and Pay online is in test mode:
  409, nothing written. The same rule refuses a pass's pay now, a new pass
  payment link (409) and the public pay page (`UNAVAILABLE`).
- TERM-1: the ticket's earlier card terminal requests that ended are asked
  about first; one that was paid makes the ticket PAID: 409 `Ticket is already
  paid`.

Response: the payment view (as above) with `status: "PENDING"` and the checkout
in `authorizationUrl` / `accessCode`.

### `POST /payments/terminal` → 201 (new) or 200 (repeat of the same key)

TERM-1, "Card on terminal". Our server makes a Paystack payment request for the
ticket's fee and sends it to this booth's own terminal; the customer pays in
Paystack's app there. The body is the same as for cash and card; an amount, a
terminal id or a mode is refused (400). The answer never shows Paystack's
request code.

TERM-2: an optional `"via": "app"` means that the booth app opens Paystack's app
itself. Every check, the row and the saved request are the same, but **nothing
is pushed**; the app opens Paystack's app with this answer's own `amountKobo`
and `terminal.offlineReference`, unchanged. Any other value of `via` is 400.
Without it the request is pushed, so an older app keeps working. The fallback
when Paystack's app does not open or take it is `terminal/resend`, below: the
same request, pushed.

The order: idempotency key; the per-operator lock; no other payment open for
the operator, the ticket or the terminal; the ticket's earlier terminal
requests asked about once more; the terminal online and free; the PENDING row
(the fee snapshot, the terminal, the mode); the request; the request **saved**;
then the push (not with `via`).

| What happens | Answer | The payment |
|---|---|---|
| switched off, no terminal at the booth, or no key | 409 | none |
| terminal offline / busy | 409, `terminal: "offline"` / `"busy"` | none |
| Paystack does not answer about the terminal | 503 | none |
| another payment open for the operator, ticket or terminal | 409 `pendingPaymentId` | none new |
| the request is refused, or its answer is not our amount, NGN and mode | 502 `paymentId` | ABANDONED, never sent |
| no answer to the request | 503 `paymentId` | ABANDONED, never sent |
| the push is refused | 502 `paymentId` | ABANDONED (still re-checked) |
| no answer to the push | 201, `terminal.delivered: false` | PENDING, checked within seconds |
| sent, or made for the app to open (`via`) | 201 | PENDING |

The payment view of every route has `terminal`: `null` for other payments, else

```json
{ "mode": "test", "terminalName": "Booth 1", "sentAt": "...", "delivered": true,
  "offlineReference": "4634337895939", "cancelInSeconds": 41, "resendInSeconds": 0 }
```

`offlineReference` (TERM-2): Paystack's reference of this request, for opening
Paystack's app. Only in the operator's own payment, only while it is PENDING,
inside the payment window and already saved as given out; else `null`. Never
logged, never in the portal. It is not proof of anything. `sentAt`: when the
request was last given out, by a push or to the app.

`delivered`: the terminal received the last push (asked about 3 and 8 seconds
after it). It says nothing about the money. The waits are counted by the
database clock.

**PAID only** from Paystack's verify answer (docs/schema.md,
`payment_terminal_guard`): asked at 15, 30, 45, 60, 90, 120, 180 and 240 s
inside the payment window, then by the 2-minute sweep. A payment that was sent
and ended unpaid is asked again for 24 hours after it ended: at every sweep for
30 minutes, then once in each 15 minutes. An answer we do not understand, a
refused key, a 404 or no answer changes nothing. There is no webhook. What
Paystack's app tells ours on the device is never sent here and settles nothing.

### `POST /payments/:id/terminal/check` (PAYMENT_OPERATOR, own) → 200

TERM-2: the operator is back in the booth app from Paystack's app. No body. The
server asks Paystack about this payment now, on the same verify path as the
timer, instead of at its next tick, and answers with the payment view.

- Only the caller's own card terminal payment; anything else is 404.
- Paystack is asked at most once in 5 seconds for each payment (Redis). Sooner,
  or when the payment has ended, or without Redis: the payment as it is, and
  nothing is asked. Never an error: the timer goes on by itself.
- No answer from Paystack changes nothing. PAID follows the rules above, unchanged.
- Nothing is sent to the terminal, and nothing the device saw is accepted here.

### `POST /payments/:id/terminal/resend` (PAYMENT_OPERATOR, own, at an in-service BOOTH) → 200

"Send again": the SAME request to the same terminal, never a new one; at most
once in 10 seconds. No body. Paystack is asked first: if it was paid, or
failed, that is recorded, nothing is sent, and the payment view is returned.

- Not the caller's own terminal payment: 404. Not PENDING, past the payment
  window, sent less than 10 seconds ago, terminal offline or busy: 409.
- Paystack does not answer: 503, nothing sent. It refuses the push: 502; the
  payment stays PENDING.
- Audited when sent: `PAYMENT_TERMINAL_RESENT` `{ ticketNumber, reference, terminalId }`.

### `GET /payments/options` (PAYMENT_OPERATOR, at an in-service BOOTH) → 200

What this booth can offer now, and the caller's own terminal payment that is
open or ended in the last 10 minutes (Paystack's app was in front of ours, and
Android may have closed ours). Asks nothing of Paystack.

```json
{ "cash": { "offered": true },
  "online": { "offered": true, "reason": null },
  "terminal": { "offered": true, "reason": null, "mode": "test", "terminalName": "Booth 1", "canOpen": true },
  "current": null }
```

`reason` is a plain sentence when it is not offered; `current` is a payment view.
`canOpen` (TERM-2): this server accepts `"via": "app"`. An app must not send `via` to a
server that does not say so (it would be 400).

### `GET /payments/:id` (PAYMENT_OPERATOR, own) → 200

The caller's own payment; any other id is 404. Poll it until `status` is not
PENDING. `authorizationUrl` and `accessCode` only while PENDING. The ticket
summary, never the token.

### `POST /payments/:id/cancel` (PAYMENT_OPERATOR, own, at an in-service BOOTH) → 200

Sprint 4b; closes T7. Cancels the caller's own **PENDING card** payment when the
customer gives up on the card (then cash, or a new card payment, works at once:
the pending slots of the ticket and the operator are free).

```json
{ "force": true }
```

The body is optional; `force` (boolean) is its only field, and it counts only
when Paystack could not be reached.

- Any other id (another operator's, a cash payment, unknown, malformed): `404 Unknown payment`.
- **Too early**: a payment may be cancelled **60 seconds** after it started
  (its `created_at`, database clock). Before that: `409` with
  `{ message, allowedAt }`; Paystack is not asked.
- Already **SUCCESS** or **DUPLICATE**: `409`, nothing changed.
- Already **ABANDONED** or **FAILED**: `200` `outcome: "ALREADY_ENDED"`, nothing changed.
- **PENDING**: Paystack is asked once (verify, 15 s limit), outside any lock:

| Paystack says | Result |
|---|---|
| paid | settled as normal (SUCCESS, ticket PAID, or DUPLICATE); `outcome: "ALREADY_PAID"`; nothing cancelled |
| failed | the payment FAILED; `outcome: "FAILED"` |
| not paid (pending, abandoned) or no such transaction | the payment **ABANDONED**, the ticket untouched; `outcome: "CANCELLED"`, `forced: false` |
| no answer | `503` `{ message: "...cannot be confirmed...", outcome: "unknown", canForce: true }`, still PENDING; with `force: true`: **ABANDONED**, `outcome: "CANCELLED"`, `forced: true` |

**A card terminal payment (TERM-1)**, in addition:

| Situation | Result |
|---|---|
| never sent to the terminal | ABANDONED, nobody is asked |
| paid | settled, `ALREADY_PAID`, whatever the terminal is doing |
| not paid or no answer, and the terminal is busy | `409`, `terminal: "busy"`: "Cancel it on the terminal first". Nothing changes, with or without `force` |
| not paid, the terminal free | ABANDONED, `forced: false` |
| no answer from Paystack, or the terminal is offline or does not answer | `503` `canForce: true`, still PENDING; with `force: true` ("cancel anyway"): ABANDONED, audited `forced: true` |

The terminal is asked first and Paystack second, so a payment the customer
finishes in between is seen as paid.

A request cannot be taken back at Paystack, so a cancelled one is still
re-checked for 24 hours.

The write locks the ticket row, then the payment, and re-reads the payment: if
a webhook settled it meanwhile, nothing is cancelled (`ALREADY_PAID`).
Audited (every cancel, forced or not, with the operator):
`PAYMENT_CANCELLED` `{ ticketNumber, forced }`.

```json
{ "outcome": "CANCELLED", "forced": false, "payment": { ...the payment view, status ABANDONED... } }
```

A Paystack SUCCESS that arrives after a cancel still settles the payment (see
below): LATE_SUCCESS (ticket PAID), or DUPLICATE if the ticket was paid by cash
meanwhile. **The idempotency key of a cancelled attempt replays the cancelled
payment**: "Try card again" needs a new key.

### How a card payment ends

A card payment leaves PENDING only on Paystack's word (signed webhook, or a
verify check at 20, 45, 90, 150 and 240 s inside the payment window, then the
2-minute sweep). Paystack's amount must equal the ticket's fee (kobo) in NGN,
or nothing happens. In the same transaction (ticket row locked first):

- **SUCCESS**: the payment SUCCESS and the ticket PAID.
- **Ticket already PAID** (for example cash was taken, then the customer finished
  the checkout): the payment becomes **DUPLICATE**, keeps Paystack's time and
  payload, the ticket is not touched, and an ERROR `DOUBLE_PAYMENT` with the
  reference is logged. Not revenue: refund it in the Paystack dashboard.
- **Ticket expired**: the payment SUCCESS and the ticket PAID; it stays EXPIRED
  and cannot exit; a `LATE_SUCCESS_EXPIRED` warning is logged.
- **Late SUCCESS after ABANDONED or FAILED**: accepted, `LATE_SUCCESS` warning
  (or DUPLICATE, above, if the ticket was paid meanwhile).
- FAILED on Paystack's failure; ABANDONED past the window when Paystack says it
  is not paid, or at once when Paystack has no such transaction and never gave
  a checkout. No answer from Paystack changes nothing.
- **Ended card payments are checked again (T8, Sprint 4b fix).** A CARD payment
  that ended ABANDONED or FAILED (a cancel at the booth included) is still
  verified by the delayed checks and the 2-minute sweep for
  **`LATE_CHECK_MINUTES` = 30 minutes** after it ended (its `updated_at`,
  database clock), also when the ticket was paid by cash meanwhile. At most one
  Paystack call per payment per sweep. Only Paystack's SUCCESS changes it, by
  the rules above (LATE_SUCCESS, or DUPLICATE); any other answer, or none,
  changes nothing. SUCCESS and DUPLICATE payments are never checked again, so a
  DUPLICATE is never reprocessed.

---

## Paystack webhook

### `POST /paystack/webhook` (signed) → 200

Paystack's own call. The `x-paystack-signature` header must be the
HMAC-SHA512 of the exact request bytes with the secret key.

- Bad or missing signature: **401**, nothing changes.
- Valid signature, unknown reference: **200**, nothing changes.
- Valid `charge.success`: settles as above (idempotent: a repeat, even at the
  same moment, changes nothing more). Valid `charge.failed`: PENDING → FAILED.
  Any other event: 200, nothing changes.

Response: `{ "received": true }`.

PAY-2: a Paystack answer settles only a payment started with Paystack
(`payment.provider = PAYSTACK`); for any other it is logged
`WRONG_PROVIDER` and changes nothing.

PASS-2c: for a PASS payment the webhook never settles or fails anything. A
valid `charge.success` for one that is not yet paid only asks for a verify
(at most one per reference in a short window); every other event for a pass
payment changes nothing. Answer `{ "received": true }` either way.

---

## Payment provider (PAY-2)

The server picks the card gateway for NEW card payments: `PAYMENT_PROVIDER`
= `paystack` (default) or `monnify`; anything else stops the server from
starting (so does a non-sandbox Monnify key). The booth app is the same for
both: `POST /payments/card` starts the payment and returns the checkout in
`authorizationUrl` (Paystack's checkout, or Monnify's `checkoutUrl` on
`sandbox.sdk.monnify.com`); `accessCode` is Paystack's only. The payment view
also carries `provider` (`PAYSTACK`, `MONNIFY`, or `null` for cash), for
display only.

Every payment keeps its own provider, and every confirmation (the delayed
checks, the sweep, the late check, cancel, the payment window, the webhooks)
uses THAT provider, whatever the setting says now. If a payment's provider has
no keys configured, it stays PENDING with an ERROR log (`PROVIDER_NOT_CONFIGURED`)
and is never marked paid; cancel then answers 503 with `canForce`, as for a
gateway that cannot be reached.

**Monnify** (sandbox only): the server signs in (`POST /api/v1/auth/login`),
starts the checkout (`init-transaction`, the amount in naira written exactly
from integer kobo, `paymentMethods: ["CARD", "ACCOUNT_TRANSFER"]`, TRANSFER-1;
never USSD or phone number; Monnify's echoed `enabledPaymentMethod` must be the
same set, in any order, or no checkout opens), and confirms with the query API
(`GET /api/v2/merchant/transactions/query?paymentReference=`). A payment
becomes SUCCESS only when that query says `paymentStatus` PAID, our reference,
`amountPaid` exactly our amount, in NGN. PARTIALLY_PAID, OVERPAID, PENDING,
FAILED, REVERSED, EXPIRED and anything unknown are never paid. A Monnify
checkout lives 40 minutes, so an ended Monnify payment is late-checked until
45 minutes after it started, whatever the payment window. The direct
card-charge endpoint is never used.

**TRANSFER-1.** A Monnify payment is ONLINE until confirmed. Its method is
set from Monnify's `paymentMethod` in the verify answer, in the update that
makes it SUCCESS or DUPLICATE: `CARD` → CARD, `ACCOUNT_TRANSFER` → TRANSFER;
never from a webhook body (a Monnify settle from any source but verify is
refused). Money Monnify reports that we do not accept goes on the attention
list (`GET /admin/payments/attention`) and is never paid: PARTIALLY_PAID →
PART_PAYMENT, OVERPAID → OVER_PAYMENT, REVERSED, PAID failing the rule →
by amount (PART, OVER, or AMOUNT_MISMATCH), PAID by any other or unreadable
method → UNEXPECTED_METHOD. A payment on the list is never settled, even if
Monnify later answers a clean PAID. The Monnify window is
`transferWindowMinutes`.

### `GET /monnify/return` (public) → 200, `text/html`

Where Monnify's checkout sends the customer:
`?paymentReference=...&transactionReference=...&paymentStatus=...`. None of
these is trusted. For one of OUR PENDING Monnify payments (a `QRP_` reference)
a verify is asked for, at most once per minute per reference; for anything
else nothing happens. The page is the same static page for every request
("Hand the device back to the booth operator..."), `Cache-Control: no-store`.
PASS-2: for a pass link's payment the page says instead "Your payment is
being confirmed. Collect your sticker at the market office."; it shows
nothing about the pass, and the verify is the same.
At most 30 requests per minute per address: then **429** with the same page.

### `POST /monnify/webhook` (signed) → 200

Monnify's own call (sent signed in production only). In order: at most 120
per minute per address (**429**); if `MONNIFY_WEBHOOK_IPS` is set, only those
addresses (**401**); the `monnify-signature` header must be the HMAC-SHA512 of
the exact request bytes with the Monnify secret key, hex (**401**, nothing
changes, if bad or missing). A valid `SUCCESSFUL_TRANSACTION` for one of our
Monnify payments (PENDING, ABANDONED or FAILED) asks for a verify, at most
once per minute per reference; **the body itself never settles anything**.
A valid `REJECTED_PAYMENT` (TRANSFER-1) for one of our payments only puts it
on the attention list (reason REJECTED, with `paymentSourceInformation.amountPaid`
as the amount received): it never changes a status or an amount and asks for
no verify; on a payment already SUCCESS or DUPLICATE nothing is written and an
ERROR `MONNIFY_REJECTED` is logged.
Response: `{ "received": true }`.

---

## Admin: transfers needing attention (TRANSFER-1, ADMIN only)

Payments with money their gateway reports that we did not accept (Monnify; a
Paystack pass payment; TERM-1: a card terminal payment). Never revenue, never
PAID; nothing here settles or refunds (that is done in that gateway's
dashboard). `text` names the payment's own gateway: `Monnify`, `Paystack`, or
`E-Parking Solution Paystack` for a card terminal.

### `GET /admin/payments/attention?state=open|handled|all` → 200

`state` defaults to `open` (not yet handled). Newest first, at most 500 rows.

```json
[ { "id": "uuid", "reference": "QRP_...", "ticketNumber": "...", "method": "ONLINE", "provider": "MONNIFY",
    "status": "PENDING", "feeKobo": 50000, "createdAt": "...",
    "reason": "UNEXPECTED_METHOD",
    "text": "Monnify reports money received by a method we did not offer; confirm with Monnify, then settle or refund by hand.",
    "reportedAt": "...", "amountReceivedKobo": 50000,
    "booth": { "code": "BOOTH_1", "name": "Booth 1" }, "operator": "...",
    "countedAsRevenue": false,
    "handled": null } ]
```

`handled` is `{ "at": "...", "by": "...", "note": "..." | null }` once marked.
No token, checkout link or Monnify answer is ever in a row.

PASS-1: a pass payment is listed too, with `ticketNumber` and `booth` `null`
and `pass` `{ "id", "plate", "holderName", "periodSeq" }` (`null` for a ticket
payment). Reason `PASS_CANCELLED`: Monnify confirmed a payment for a pass
cancelled meanwhile; never PAID; refund it in the Monnify dashboard.

### `POST /admin/payments/:id/attention-handled` → 200

Body `{ "note": "..." }` (optional, at most 500 characters). Records that the
money was settled or refunded off-system: writes only the handled time
(database clock), the admin and the note; never the status, amount or method
(the database refuses that). Audited: `PAYMENT_ATTENTION_HANDLED`
`{ reference, reason, note }`. **404** for an unknown or malformed id or a
payment not on the list; **409** once handled. Response `{ "id": "uuid", "handledAt": "..." }`.

---

## Admin: passes (PASS-1, ADMIN only)

Passes are created, paid for in cash and printed in the Admin Portal
(`docs/pass-flow.md`; CLAUDE.md `### Passes`). Every route is ADMIN only
(403 for every other role, 401 without a token). Every write locks the pass
row first; the database backs every rule (`docs/schema.md`, 0009). A pass QR
token appears in ONE answer only (the sticker) and is never logged or
audited. Amounts are whole kobo typed by the admin; an app never sends one.

### Customer categories

#### `GET /admin/customer-categories` → 200

`[ { "id", "code", "name", "allowedMonths": [1, 3, 6, 12], "receiptRequired": false, "isActive": true, "createdAt", "updatedAt" } ]`,
active first, then by name.

#### `POST /admin/customer-categories` → 201

`{ "code": "REGULAR", "name": "Regular user", "allowedMonths": [1, 3, 6, 12], "receiptRequired": false }`.
`code` as a vehicle category's (upper case); `name` 1–60 characters;
`allowedMonths` 1–12 distinct whole numbers from 1 to 24 (sorted on save).
**409** for a code already used. Audited `CUSTOMER_CATEGORY_CREATED`
`{ code, name, allowedMonths: "1, 3, 6, 12", receiptRequired }`.

#### `PATCH /admin/customer-categories/:id` → 200

Any of `name`, `allowedMonths`, `receiptRequired`, `isActive`. Passes already
created keep what they were created with. **400** when nothing changes.
Audited `CUSTOMER_CATEGORY_UPDATED` `{ code, field: { from, to } }`.

### Receipt images

#### `POST /admin/pass-receipts` → 201

The image ITSELF is the request body (not JSON, not a form), any
`Content-Type`: the type is decided from the leading bytes, JPEG
(`FF D8 FF`) or PNG (`89 50 4E 47 0D 0A 1A 0A`) only, else **400**. At most
5 MB (5 242 880 bytes), else **413**. The original bytes are kept, written
once to the private receipts directory under a new id, with their SHA-256.
Response `{ "id": "uuid", "contentType": "image/png", "sizeBytes": 12345, "uploadedAt": "..." }`.
Audited `PASS_RECEIPT_UPLOADED` `{ contentType, sizeBytes }`. The id is then
sent as `receiptFileId` when creating the pass.

#### `GET /admin/passes/:id/receipt` → 200, the image

Headers: `Content-Type` (the stored type), `X-Content-Type-Options: nosniff`,
`Content-Disposition: attachment; filename="receipt-<PLATE>.<jpg|png>"`,
`Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'; sandbox`.
The file's SHA-256 is checked on every read: a missing or damaged file is
**500** ("Restore it from the backup"), never served. **404** for a pass
without a receipt. EVERY view is audited: `PASS_RECEIPT_VIEWED` `{ plate }`.

### Passes

A pass view (no token, no receipt bytes):

```json
{ "id": "uuid", "holderName": "Ada Obi", "phone": "+2348012345678", "email": "ada@example.com",
  "plate": "ABC 123", "vehicleCategory": { "id", "code": "CAR", "name": "Car" },
  "customerCategory": { "id", "code": "REGULAR", "name": "Regular user" }, "allowedMonths": [1, 3, 6, 12],
  "hasReceipt": false, "state": "UNPAID", "today": "2026-12-09", "validUntil": null,
  "sticker": null,
  "awaitingPayment": { "periodId": "uuid", "seq": 1, "months": 1, "amountKobo": 1500000, "amountFrozen": false,
                       "linkLive": false, "paymentPending": false },
  "periods": [ { "id", "seq": 1, "months": 1, "amountKobo": 1500000, "status": "UNPAID", "startDate": null, "endDate": null,
                 "createdAt", "createdBy": "Admin", "paid": null } ],
  "createdAt", "createdBy": "Admin", "cancelled": null, "canCancel": true }
```

- `state`: `UNPAID` (never paid), `ACTIVE` (a paid or imported period covers
  `today`, the Lagos date on the database clock), `EXPIRED`, `CANCELLED`.
  `validUntil`: the latest paid end date (YYYY-MM-DD, Lagos).
- `sticker`: `null` until the first payment (no QR); then
  `{ "printed": false, "printCount": 0, "firstPrintedAt": null }`.
- `awaitingPayment`: the period waiting for payment (the first, or a
  renewal), or `null`. `amountFrozen` (PASS-2): a payment of any status
  exists for it, or a payment link for it is not revoked and not used (an
  expired one included). `linkLive`: such a link exists. `paymentPending`:
  an online payment for it is PENDING.
- `periods[].paid`: `{ "method": "CASH", "paidAt", "by": "Admin" }` once PAID.
- `cancelled`: `{ "at", "by", "reason" }`. `canCancel`: no paid period and
  no SUCCESS or PENDING payment.

#### `GET /admin/passes?state=all|unpaid|link|sticker|active|expiring|expired|cancelled|everything&q=...` → 200

Newest first, at most 1000; the views without `periods`. PASS-2c: every
state except `cancelled` and `everything` leaves cancelled passes out (`all`
is "all not cancelled"); `cancelled` lists only them; `everything` lists
both. A pass is never deleted. `link` (PASS-2):
unpaid, with a payment link not revoked and not used. `sticker`: paid,
sticker not printed yet. `expiring`: active, valid until within 7 days. `q`
matches the plate typed any way ("abc-123" finds "ABC 123"), the name, or
the phone (4+ digits).

#### `GET /admin/passes/:id` → 200

The view. **404** for an unknown or malformed id. PASS-2: it also has
`payLink`, the latest link of the period waiting for payment, or `null`
(never the token: only its hash is stored):

```json
{ "state": "LIVE", "createdAt", "createdBy": "Admin", "expiresAt", "openCount": 2, "firstOpenedAt",
  "usedAt": null, "revokedAt": null, "revokedBy": null, "revokedReason": null,
  "email": { "status": "ACCEPTED", "at", "error": null } }
```

`state`: `LIVE`, `EXPIRED` (not revoked: it still freezes the amount),
`REVOKED` (`revokedReason` `ADMIN`, `REPLACED`, `EMAIL_FAILED`,
`CANCELLED`, or PASS-2c `CHECKOUT_STOPPED`), `USED` (the period was paid).
PASS-2c: `via` is `EMAIL` (sent to the holder) or `DESK` (shown at the desk
by Pay now, never emailed; its `email` is `null`). `openCount` is a hint only: mail
scanners open links too. `email.status`: `SENDING`, `ACCEPTED`, `FAILED`,
SendGrid's `DELIVERED`, `BOUNCED`, `DROPPED`, `DEFERRED` (PASS-2b), or
`NO_ANSWER` (still SENDING 2 minutes after it was made, on the database
clock: the server may have stopped before sending; the link stays usable
until the admin revokes it or sends a new one). PASS-2b: `NO_ANSWER` was
called `NOT_SENT` in PASS-2a; `NOT_SENT` now means "email is off on this
server".

PASS-2b: the view also has `mailDelivery` (`off`, `sendgrid-sandbox` or
`sendgrid`: this server's `MAIL_DELIVERY`) and `emails`, the latest link email
and the latest receipt email of the pass:

```json
{ "link": { "status": "DELIVERED", "at", "attempts": 1, "error": null, "periodId", "periodSeq": 1 },
  "receipt": { "status": "FAILED", "at", "attempts": 5, "error": "unreachable", "periodId", "periodSeq": 1,
               "resendable": true },
  "reminder": { "status": null, "at": null, "error": null,
                "dueFrom": "2026-12-28T00:00:00.000Z", "endDate": "2027-01-04T00:00:00.000Z", "ended": false } }
```

PASS-4: `reminder` is the renewal reminder of the pass's latest paid or
imported period (the one that ends last), or `null` while no period has an
end date. `status` is `null` when that period has no reminder row (not due
yet: `dueFrom` is 7 days before `endDate`; or `ended`: the pass ended without
one, e.g. email was off). Otherwise the row's status as above (`NO_ANSWER`:
still SENDING 15 minutes after its last change). `error` adds `no-answer`
(SendGrid did not answer: not tried again), `renewed`, `ended`, `cancelled`,
`no-address`. `dueFrom` and `endDate` are calendar dates. There is no
endpoint to send a reminder: the hourly job does it, once per period.

Each is `null` when none was made. `status` as above, plus `NOT_SENT` (email
off when it was due). A receipt still SENDING 15 minutes after it was made is
`NO_ANSWER` (its job was lost). `resendable`: the receipt FAILED, BOUNCED,
DROPPED, was NOT_SENT, or is NO_ANSWER. `error` is a short fixed category
(`timeout`, `unreachable`, `refused-key`, `refused-request`, `too-large`,
`rate-limited`, `sendgrid-error`, `refused`, `mail-off`, `replaced`), never
SendGrid's own text.

PASS-2c: `awaitingPayment.online` is the period's online payment in
progress, or `null`: `{ "provider": "PAYSTACK", "startedAt", "via": "DESK",
"checkoutExpired": false }` (`checkoutExpired`: 45 minutes have passed since
it started, on the database clock). Never its token or reference. `deskPay`
is `{ "available": true, "provider": "PAYSTACK", "reason": null }`, or
`available: false` with the reason in plain words: the gateway's keys are
missing, `PASS_PAY_URL` is not set, or the amount is under the gateway's
minimum (Paystack ₦50, Monnify ₦20). `null` when the pass is cancelled or no
period waits for payment.

#### `POST /admin/passes` → 201

```json
{ "holderName": "Ada Obi", "phone": "+234 801 234 5678", "email": "Ada@Example.com", "plate": "abc-123",
  "vehicleCategoryId": "uuid", "customerCategoryId": "uuid", "months": 1, "amountKobo": 1500000,
  "receiptFileId": "uuid" }
```

Saved UNPAID with period 1, no QR. **400**: a field malformed; an inactive
category; `months` not one the category allows; `amountKobo` not a whole
number from 1 to 2 147 483 647, or below the minimum (`passMinAmountKobo`)
when it is on; no `receiptFileId` for a category that requires one.
**409**: the plate already has a pass not cancelled ("Renew that pass
instead"; also when two creates race: the database decides), or the receipt
is already attached to another pass. Audited `PASS_CREATED`
`{ plate, holderName, customerCategory, months, amountKobo }` and
`PASS_AMOUNT_SET` `{ plate, periodSeq: 1, amountKobo }`.

#### `POST /admin/passes/:id/renewals` → 201

`{ "months": 3, "amountKobo": 4000000 }`. A new UNPAID period; its dates are
set when it is paid (the day after the latest end date, or the day it is
paid if later). **409**: the first period is not paid yet, a renewal is
already waiting, or the pass is cancelled. Audited `PASS_RENEWAL_OPENED` and
`PASS_AMOUNT_SET`. Returns the view.

#### `PATCH /admin/passes/:id/periods/:periodId` → 200

`{ "amountKobo": 1200000 }`: change the amount of the period waiting for
payment. **409** once any payment of any status exists for it, or while a
payment link for it is not revoked and not used, an expired one included
("frozen"; the database refuses both too). A revoked link alone does not
freeze it. Audited `PASS_AMOUNT_SET` `{ plate, periodSeq, amountKobo: { from, to } }`.

#### `POST /admin/passes/:id/periods/:periodId/cash` → 201 (new) or 200 (repeat of the same key)

`{ "idempotencyKey": "8-100 of A-Z a-z 0-9 _ -" }`: "Confirm ₦N cash received"
by the signed-in ADMIN (the only cash an admin confirms). A CASH SUCCESS
payment of the period's amount, no booth, `device_ref` from `X-Device-Id`
or `admin-portal`; the period becomes PAID and the DATABASE sets its dates;
the pass's first payment also issues its QR. A repeat with the same key gets
`{ "created": false, "pass": ... }` and writes nothing; another key for a
paid period gets **409**. **409** too while an online payment for the
period is in progress, or for a cancelled pass. Audited
`PASS_CASH_CONFIRMED` `{ plate, periodSeq, amountKobo, startDate, endDate }`.
Response `{ "created": true, "pass": { view } }`.

#### `POST /admin/passes/:id/cancel` → 200

`{ "reason": "Wrong plate typed" }` (1–200 characters). Only while the pass
has no paid period and no SUCCESS or PENDING payment (ABANDONED and FAILED
are fine); else **409**. The plate is free again. A payment Monnify confirms
later for a cancelled pass is recorded and goes to the attention list
(`PASS_CANCELLED`), never PAID. Audited `PASS_CANCELLED` `{ plate, reason }`.

#### `POST /admin/passes/:id/sticker` → 200

What the sticker print page needs. **409** for a pass never paid ("no
sticker until its payment is confirmed"; the answer has no token) or
cancelled. Each call is one print: the print count goes up.
`Cache-Control: no-store`.

```json
{ "token": "43 base64url characters", "holderName": "Ada Obi", "plate": "ABC 123",
  "vehicleCategory": "Car", "customerCategory": "Regular user", "validUntil": "2027-01-08",
  "printCount": 1, "brandLine": "...", "contactLine": "..." }
```

A reprint or a renewal gives the SAME token. Audited `PASS_STICKER_PRINTED`
`{ plate, printCount }` (never the token); the portal labels it "QR issued
for printing" (the server cannot know whether it printed).

#### `POST /admin/passes/:id/periods/:periodId/link` → 201 (PASS-2)

"Send payment link" (or "Send a new link"). No body. In one transaction:
any live link of the period is revoked (`REPLACED`), a new link is saved
(its token's SHA-256 only; the database sets `created_at` and `expires_at`,
24 hours later) with an email row `SENDING`, audited `PASS_LINK_SENT`
`{ plate, periodSeq, amountKobo, expiresAt, replaced }`. Then, after the commit, the
email goes to the holder: one try and one retry. Accepted: the email row
becomes `ACCEPTED`. Refused: the email row becomes `FAILED` and the link is
revoked (`EMAIL_FAILED`, audited `PASS_LINK_REVOKED`) at once, since nobody
has it.

Response `{ "pass": { view }, "email": { "status": "ACCEPTED" | "FAILED", "message" } }`.
**409**: email off on this server (`MAIL_DELIVERY=off`, the default: nothing
is saved), the pass is cancelled or has no email, the period is not unpaid,
the amount is below what Monnify takes, or an online payment for it is in
progress. **404**: unknown pass or period.

The email (plain text and HTML): from the market's name at
`MAIL_FROM_ADDRESS`, subject "Your parking pass payment link — <market>",
"Hello <first name>", the amount, the duration, the masked plate, and the
link `PASS_PAY_URL#<token>`. Never the QR, the phone or "E-Parking".

PASS-2b: with `MAIL_DELIVERY` `sendgrid-sandbox` or `sendgrid` the email goes
through SendGrid's v3 Mail Send API (one HTTPS POST to
`https://api.sendgrid.com/v3/mail/send`; 202 = accepted). Every message turns
click, open, subscription and Google Analytics tracking off in the message
itself and carries `custom_args: { m: <email row id> }`; `sendgrid-sandbox`
sets SendGrid's `mail_settings.sandbox_mode` (checked, never delivered). A
refusal is told to the admin in plain words ("SendGrid refused our key",
"SendGrid could not be reached", …), never in SendGrid's own text.

#### `POST /admin/passes/:id/periods/:periodId/link/revoke` → 200 (PASS-2)

`{ "note": "wrong amount" }` (optional, at most 200 characters). The
period's link that is not revoked and not used (an expired one included)
stops at once. Audited `PASS_LINK_REVOKED` `{ plate, periodSeq, reason:
"ADMIN", note }`. **409** if there is none. Returns the view.

#### `POST /admin/passes/:id/periods/:periodId/receipt-email` → 201 (PASS-2b)

No body. "Send receipt again": for the period's online payment (CARD or
TRANSFER) whose latest receipt email FAILED, BOUNCED, DROPPED, was NOT_SENT,
or is NO_ANSWER. A new email row SENDING (an older one still SENDING is closed
FAILED `replaced`), audited `PASS_RECEIPT_EMAIL_RESENT` `{ plate, periodSeq }`,
then queued. Returns the view. **409**: email off on this server, the pass has
no email, the period was not paid online, or the receipt is sent or still
being sent. **404**: unknown pass or period.

#### `POST /admin/passes/:id/periods/:periodId/pay-now` → 201 (PASS-2c)

`{ "idempotencyKey" }` (a UUID, one per drawing of the pass page). Pay at the
desk: under the period's lock, ONE pay link marked `DESK` (never emailed; a
live link of the period is revoked `REPLACED`), audited
`PASS_DESK_PAY_OPENED` `{ plate, periodSeq, amountKobo, provider, expiresAt,
replaced, device }`, then ONE checkout with the server's gateway exactly as
the pay page's Pay button makes it (`POST /pass-pay/checkout`). Answer
(`Cache-Control: no-store`):

```json
{ "state": "CHECKOUT", "token": "<43 characters>", "payUrl": "https://<API_HOST>/pay",
  "checkoutUrl": "https://checkout.paystack.com/...", "provider": "PAYSTACK",
  "amountKobo": 1500000, "expiresAt", "message", "pass": { ...the view } }
```

This answer is the ONLY place the token leaves the backend: the portal draws
`payUrl#token` as a QR and forgets it. `state` `WAIT`: the gateway did not
answer the start yet (it is checked). `UNAVAILABLE`: the gateway refused to
start it: no token, the link is revoked `CHECKOUT_STOPPED` at once (audited
`PASS_LINK_REVOKED` reason `CHECKOUT_NOT_STARTED`). **409**: not available
here (the `deskPay` reason), the same key again ("the QR cannot be shown
again"), a payment of the period is in progress, an earlier checkout ended
less than 45 minutes after it started (with the time to try again), the
period is paid, or the pass is cancelled. **503**: Redis is not available.

#### `POST /admin/passes/:id/periods/:periodId/check-payment` → 200 (PASS-2c)

"Check payment now": one verify of the period's PENDING payment with its own
gateway, at most one per 10 seconds per payment (`{ "queued": false }` within
them). Audited `PASS_PAYMENT_CHECK_ASKED` `{ plate, periodSeq, reference,
device }`. It changes nothing itself: only the gateway's answer does.
`{ "queued", "message", "pass" }`. **409**: no payment in progress.

#### `POST /admin/passes/:id/periods/:periodId/checkout/stop` → 200 (PASS-2c)

`{ "note"? }` (at most 200 characters). "Stop this checkout" (the portal asks
for confirmation first). Under the period's lock the payment's own gateway is
asked first (verify):

- paid → settled as any verify: `{ "result": "PAID", "message", "pass" }`;
- no answer (or the gateway's keys are missing) → **409**, nothing changes;
- money that is not ours to accept → **409**, the payment is on the attention
  list;
- unpaid → the payment `ABANDONED`, the period's live link revoked
  `CHECKOUT_STOPPED`, audited `PASS_DESK_PAY_STOPPED` `{ plate, periodSeq,
  reference, provider, gatewayAnswer, device, note? }`:
  `{ "result": "STOPPED", "message", "pass" }`. A new checkout or cash may
  follow at once. Money that arrives later is `DUPLICATE` (if the period was
  paid meanwhile) or `LATE_SUCCESS`, and is refunded in the gateway's
  dashboard.

**409** also when no payment is in progress.

#### The receipt email (PASS-2b)

When the gateway's verify answer makes a period PAID through its link (PASS-2c: either gateway), the SAME
transaction saves an email row `PASS_RECEIPT` for the payment: `SENDING`, or
`NOT_SENT` when email is off (nothing is sent). After the commit one job goes
to the BullMQ queue `mail`. The job holds only `{ paymentId }`; the message is
rebuilt from the database when it is sent. 5 attempts, exponential backoff
from 30 s; after the 5th failure the row is `FAILED` and the pass page shows
"Receipt email not sent" with **Send receipt again**. Not for cash.

The email: from the market's name at `MAIL_FROM_ADDRESS`, subject "Your
parking pass receipt — <market>", "Hello <first name>", "We have received
your payment. Thank you.", the vehicle, the amount paid, card or bank transfer
and the time (Lagos), our reference, the dates the pass is valid, and the
market's name and contact line. Never the QR, a link or a token.

## Test email (PASS-2c, ADMIN only)

### `GET /admin/mail/test` → 200

```json
{ "mailDelivery": "sendgrid-sandbox", "domain": "gsds.com.ng", "allowedCount": 1,
  "perAdminPerHour": 3, "perSitePerDay": 10,
  "last": { "status": "ACCEPTED", "at", "error": null } }
```

`domain` is the sending domain (from `MAIL_FROM_ADDRESS`); `allowedCount`
the number of addresses in `MAIL_TEST_ALLOW` (never the addresses). `last`:
the latest test email's row (`NO_ANSWER` when still SENDING after 2
minutes), or `null`.

### `POST /admin/mail/test` → 200

`{ "to", "sample"? }`. `sample` (PASS-4): `TEST` (default) or `REMINDER`;
anything else is **400**. `TEST`: ONE fixed message (subject "Test email
from <market>", the market's name; no pass, link, token, plate or amount).
`REMINDER`: the renewal reminder's real text with sample data (the name
"Sample Holder", the plate `ABC••••Y`, an end date 5 days after today in
Lagos, on the database clock); no pass is read or touched and no
PASS_REMINDER row is made. Either goes to that one address,
through the same transport as pass mail (click and open tracking off).
In this order:

1. not an address → **400**;
2. email off (`MAIL_DELIVERY=off`) → `{ "result": "off", "message" }`,
   nothing sent, audited without an address;
3. the address is not on the sending domain and not in `MAIL_TEST_ALLOW` →
   **400** "Test emails go only to addresses on our own sending domain…",
   nothing sent; the address is never echoed, logged or kept (the audit row
   has none);
4. at most 3 an hour per admin and 10 a day per site (Redis; **429** over
   them, **503** when Redis is down: nothing sent);
5. an `email_message` row `MAIL_TEST` (no pass), the send, then
   `{ "result": "sent" | "refused", "emailId", "message" }` (`sent`: the
   mail service accepted it; delivery is SendGrid's next event; in sandbox
   mode it is checked, not delivered). Audited `MAIL_TEST_SENT`
   `{ to, result, device }`, plus `sample: "REMINDER"` for the sample.

No address, subject or body is ever written to a log.

## SendGrid events (PASS-2b, public, signed)

### `POST /sendgrid/events` → 200

SendGrid's Signed Event Webhook. At most 120 calls a minute per address, then
**429**. Before anything in the body is read, the ECDSA signature
(`X-Twilio-Email-Event-Webhook-Signature`, base64 DER) over the timestamp
(`X-Twilio-Email-Event-Webhook-Timestamp`) followed by the raw body bytes is
checked with `SENDGRID_EVENT_PUBLIC_KEY` (SendGrid's P-256 verification key,
base64). No key configured, no or a bad signature, an altered body, or a
timestamp more than 10 minutes old or 1 minute ahead → **401**, nothing
changes. A body that is not JSON → **400** from the body parser, nothing
changes.

Each event names our email row by `m` (we send `custom_args: { m: <id> }`):
`delivered` → DELIVERED, `bounce` → BOUNCED, `dropped` → DROPPED,
`deferred` → DEFERRED, `spamreport` → DELIVERED (and a warning log). A
status only moves to one of equal or higher rank (DEFERRED < DELIVERED <
BOUNCED, DROPPED), so late or out-of-order events never undo a later one;
`last_event_at` is set on the database clock. Other events, unknown ids and
malformed entries are ignored. The address and the other fields are never
stored or logged. Response `{ "ok": true, "applied": n }`.

## Pass payment page (PASS-2, public)

The holder's link is `PASS_PAY_URL#<token>`: the token travels in the `#`
fragment, which browsers never send to a server. The page's script reads it,
removes it from the address bar, and POSTs it.

Every answer below has `Cache-Control: no-store`, `Referrer-Policy:
no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
the CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src
'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none';
base-uri 'none'`: nothing from any other origin.

### `GET /pay`, `GET /pay.js`, `GET /pay.css` → 200

The static page, its script and its style. The page fills itself with
`textContent` only.

### `POST /pass-pay/view` → 200

`{ "token": "43 base64url characters" }`. Read-only for the payment: it never
opens a checkout and never writes a payment (mail scanners may call it). It
writes only the open hint (`open_count`, `first_opened_at`) of a live link.

```json
{ "state": "LIVE", "brandLine": "Garki Market Parking", "firstName": "Ada", "surnameInitial": "O",
  "plateMasked": "ABC••••Y", "vehicleType": "Car", "customerCategory": "Regular user",
  "months": 1, "amountKobo": 1500000 }
```

Exactly these keys when `LIVE`; otherwise only `{ "state" }`: `PAID` (the
period is paid or the link used), `EXPIRED`, or `INVALID` (unknown,
malformed, missing, replaced, revoked, or the pass cancelled: one answer,
byte for byte). At most 20 calls a minute per address, then **429**.

### `POST /pass-pay/checkout` → 200

`{ "token" }`: the Pay button, the only public call that may open a
checkout (PASS-2c: with the server's gateway, `PAYMENT_PROVIDER`). Answers
`{ "state": "CHECKOUT", "checkoutUrl" }`, `{ "state": "WAIT" }` (a checkout
is being opened, or an earlier one may still be paid: try again in a few
minutes), `{ "state": "UNAVAILABLE" }` (the gateway is not configured or
refused, or the amount is under its minimum), or the view's other states.
Under a lock per period:

- a PENDING payment of the period younger than 40 minutes: the SAME
  checkout, the gateway not asked again;
- an older one: its own gateway is asked (verify) first; it settles it or
  abandons it after 45 minutes;
- a new checkout only when no payment of the period is PENDING and none
  ended within 45 minutes of its creation, unless an admin stopped it (its
  link revoked `CHECKOUT_STOPPED`);
- the payment: `ONLINE`, the server's gateway (`PAYSTACK` or `MONNIFY`),
  the period's amount, the link's sender as its operator, `pass_pay_link_id`
  set; the gateway gets the anonymous customer address. Monnify: "Parking
  pass", CARD and ACCOUNT_TRANSFER. Paystack: `channels`
  `["card","bank_transfer"]`, the amount in kobo.

At most 6 calls a minute per address, then **429**.

### Pass payments in the rest of the system (PASS-1)

- Pass payments are online through the server's gateway (PASS-2; PASS-2c:
  Paystack or Monnify, each payment checked only with its own) or an admin's
  cash, never the booth's. Never from a webhook body: a signed webhook for a
  pass payment (Paystack `charge.success`, or Monnify's) only asks for a
  verify. Monnify's verify answer is judged by the ticket check (PAID, our
  reference, exact amount, NGN, a method we offered). Paystack's (PASS-2c):
  `status` `success`, our reference, `amount` exactly the period's kobo,
  `currency` NGN, `requested_amount` equal when sent (a fee passed to the
  customer is never PAID), and the method from `channel`: `card` → CARD,
  `bank_transfer` → TRANSFER, any other → the attention list. Part, over,
  wrong currency and reversed go to the attention list too. A pass payment is
  never abandoned before 45 minutes. The delayed checks, the late check and
  the sweep cover pass payments too, with the payment's own gateway; an ended
  Paystack pass payment is re-checked for 8 hours, once in each 15 minutes
  of its age. Paid: the period
  PAID (dates by the database, the QR on the first payment, the link used),
  audited `PASS_ONLINE_PAID`
  `{ plate, periodSeq, amountKobo, method, reference, startDate, endDate }`. For
  a period already paid (by cash meanwhile): `DUPLICATE`, an error log naming
  the refund in that gateway's dashboard. For a cancelled pass: the attention
  list (`PASS_CANCELLED`).
- `GET /admin/payments/attention` lists pass payments too: `ticketNumber` and
  `booth` are `null`, and `pass` is `{ "id", "plate", "holderName", "periodSeq" }`
  (`null` for a ticket payment).
- `GET /admin/reports/finance` keeps every ticket figure as it was and adds
  `passes` (a split), `passCashByAdmin` and `combined`.

`GET /admin/passes/:id` (PASS-3) also returns `insideNow` (`null`, or
`{ "visitId", "since", "gate": { "code", "name" }, "fromEarlierDay" }`) and
`visits`, the latest 50 visit rows (the shape below), newest first.

## Admin: pass visits (PASS-3, ADMIN only)

### `GET /admin/pass-visits?state=inside|closed|flagged&from&to&q&page` → 200

- `inside` (the default): every open visit, oldest first, no date range.
- `closed`: visits closed in the range, by the Lagos date of the exit,
  newest first. `flagged`: the same, only rows with `expiredAtExit` or
  `unmatchedExit`. Without `from` and `to`, the range is the last 7 Lagos
  days, today included (`range` in the answer); at most 366 days.
- `q`: part of the holder's name or of the plate (spaces and dashes ignored).
- 100 rows a page. A bad `state`, date or page is 400.

```json
{ "state": "inside", "today": "2026-12-09", "range": null,
  "counts": { "insideNow": 3, "insideFromEarlierDay": 1 },
  "total": 3, "page": 1, "pageSize": 100,
  "rows": [ { "id": "uuid",
    "pass": { "id": "uuid", "holderName": "Ada Obi", "plate": "ABC 123", "customerCategory": { "code": "REGULAR", "name": "Regular user" } },
    "entry": { "at": "...", "gate": { "code": "ENTRY_1", "name": "Entry 1" }, "operator": { "id": "uuid", "name": "..." } },
    "exit": null, "closedByAdmin": null, "open": true,
    "expiredAtExit": false, "unmatchedExit": null, "duplicateOf": null,
    "flagged": false, "fromEarlierDay": true } ] }
```

- `exit`: a gate exit `{ at, gate, operator }`; `closedByAdmin`: `{ at, by, reason }`.
- `unmatchedExit`: `NO_OPEN_ENTRY` or `DUPLICATE_EXIT` (then `duplicateOf`
  `{ visitId, exitedAt }`), for an exit row with no entry.
- `fromEarlierDay`: open, and entered on an earlier Lagos day than today (a
  likely missed exit scan); `counts.insideFromEarlierDay` counts them.
- Never phone, email or the receipt.

### `POST /admin/pass-visits/:id/close` → 200

`{ "reason": "Exit scan missed at closing" }` (1–200 characters after
trimming; else **400**). One conditional `UPDATE ... WHERE exited_at IS NULL`.
**404** for an unknown id (every miss the same), **409** when the visit is
already closed (`message` says when and how, `closedAt`). Audited
`PASS_VISIT_CLOSED` `{ reason }`, target the visit. Answers the visit row.

An admin close does **not** start the 2-minute duplicate window: a gate exit
right after it is `NO_OPEN_ENTRY`.

---

## Scans: validate and check

Both routes take the scanned text, with the `X-Device-Id` header, and **every
request that reaches a scan result writes one `scan_event`** (location,
operator, `device_ref`, database time; the ticket when one was found). A
request refused before that (401, 403, a 400 for a bad body, header or
location) writes nothing.

```json
{ "token": "<the scanned text>" }
```

`token`: a string of at most 2,048 characters (400 otherwise), trimmed. A
string not of the token's shape is the result `INVALID_QR`, decided before any
database lookup.

### `POST /tickets/validate` (EXIT_OPERATOR, at an in-service EXIT gate) → 200

ONE conditional statement, on the database clock:

```sql
UPDATE ticket SET validation_status = 'VALIDATED', validated_at = now(), validated_gate_id = $gate, validated_by_id = $operator
WHERE site_id = $site AND token = $1
  AND payment_status = 'PAID' AND validation_status = 'NOT_VALIDATED' AND now() < valid_until
RETURNING ...
```

Of any number of simultaneous validations of one ticket, exactly one is
`VALID`. The update and the scan record commit together. If the update changed
nothing, one read (which never writes) decides, in this order:

1. VALIDATED → `ALREADY_USED`
2. expired → `EXPIRED`
3. UNPAID → `PAYMENT_REQUIRED`
4. no ticket → `NOT_FOUND`
5. anything else (PAID, not validated, not expired: impossible after the update)
   → **503 `Cannot verify`**, never VALID.

### `POST /tickets/check` (all three operator jobs, each at its own kind of location) → 200

**Read-only**: never changes the ticket. The same order, with `ACTIVE` (paid,
not validated, not expired) in place of `VALID`.

### Response (both routes)

| `result` | Route | Screen | Extra fields |
|---|---|---|---|
| `VALID` | validate | Green "Valid — allow exit" | `ticket` |
| `ACTIVE` | check | Paid, not used, valid today | `ticket` |
| `PAYMENT_REQUIRED` | both | Red "Payment required — go to the payment booth" (the booth shows "Take payment ₦N") | `ticket` |
| `ALREADY_USED` | both | Red "Already used" | `usedAt`, `usedGate`, `usedBy`, `usedByYou`, `ticket` |
| `EXPIRED` | both | Red "Expired" | `validUntil`, `ticket` |
| `NOT_FOUND` | both | Red "Ticket not found" | none |
| `INVALID_QR` | both | Red "Not one of our tickets" | none |

`ticket` is the ticket summary (never the token). `scannedAt` is the scan
record's database time.

```json
{ "result": "ALREADY_USED", "scannedAt": "...",
  "usedAt": "...", "usedGate": { "code": "EXIT_1", "name": "Exit 1" },
  "usedBy": { "name": "...", "username": "exit-1" }, "usedByYou": false,
  "ticket": { ...summary... } }
```

- `usedByYou` is true when the calling operator closed the ticket. **A retry
  is never re-approved**: if a `VALID` reply was lost and the operator scans
  again, the answer is `ALREADY_USED` with `usedByYou: true`.

### Errors

| Status | When | App shows |
|---|---|---|
| 400 | bad body or header, or the operator's location does not allow it | the message |
| 401 / 403 | not signed in / wrong role | sign-in / refusal |
| 503 `Cannot verify` | the backend cannot decide safely | Grey "Cannot verify"; **never** "Valid" |
| 5xx, or no connection | anything else | Grey "Cannot verify — no connection"; never "Valid" |

There is no offline approval and no bypass: only a `VALID` result from this
backend lets a vehicle out.

### A pass at these two routes (PASS-3)

These are the old apps' endpoints. A live pass token here answers
`{ "result": "PASS_NEEDS_NEW_APP", "scannedAt": "..." }` and writes the scan
row only (with the pass); no visit is opened or closed. An app that does not
know the result shows grey "Cannot verify". Tickets are answered exactly as
above.

## Scans: the gates (PASS-3, the PASS-3 app only)

`POST /scans/entry` (ENTRY_OPERATOR, at an in-service ENTRY gate),
`POST /scans/exit` (EXIT_OPERATOR, EXIT gate), `POST /scans/check` (all three
operator jobs, each at its own kind of location). The same body, header,
`INVALID_QR` rule, scan record and errors as above.

The app (b36 and later) calls only these three for every scan, ticket or
pass: the exit screen's Validate and Check, the Check screen, the booth's
Check, and the entry operator's Pass entry screen (Record entry, Check). It
no longer calls `/tickets/validate` or `/tickets/check`; those stay for older
apps.

A token is looked up as a ticket first; the pass table (live tokens only: a
revoked token is `NOT_FOUND`) is read only when no ticket has it. A token is
never in both tables (`token_unique_across_tables`).

**A ticket**: `/scans/exit` and `/scans/check` answer exactly as
`/tickets/validate` and `/tickets/check` (the same code; tested equal). At
`/scans/entry` a ticket is `NOT_A_PASS` (`{ result, scannedAt }`), nothing
changed.

**A pass** answers `{ "result", "scannedAt", "pass": { ... }, ...extra }`,
where `pass` is what an operator may see, and nothing else:

```json
{ "holderName": "Ada Obi", "customerCategory": { "code": "REGULAR", "name": "Regular user" },
  "plate": "ABC 123", "vehicleType": "Car", "validUntil": "2027-03-08" }
```

`validUntil`: when valid today, the last day of the unbroken run of PAID or
IMPORTED periods covering today (advance renewals continue the run, a gap
ends it); otherwise the latest end date before today. Lagos dates, the
database's today. Never phone, email, receipt, pass id or token.

| `result` | Route | Extra fields | Means |
|---|---|---|---|
| `PASS_IN` | entry | none | A visit opened: let in. ONE statement: `INSERT ... SELECT ... WHERE not cancelled AND pass_valid_on(today) ON CONFLICT (pass_id) WHERE exited_at IS NULL DO NOTHING` |
| `PASS_INSIDE` | entry | `insideSince`, `entryGate`, `insideByYou` | Refused: already inside. `insideByYou` only when the calling operator opened that visit within the last 5 minutes (a retry after a lost reply) |
| `PASS_EXPIRED` | entry, check | `validUntil`, `validFrom` (the next period's start, or null) | Refused at entry: no PAID or IMPORTED period covers today (end date included) |
| `PASS_CANCELLED` | entry, check | none | Refused: the pass is cancelled (cannot happen while a cancelled pass has no QR) |
| `PASS_OUT` | exit | `enteredAt`, `entryGate` | The open visit closed: let out |
| `PASS_OUT_FLAGGED` | exit | `flag`, and see below | Let out and shown to the admin. **Exit never refuses a live pass** |
| `PASS_OK` | check | `inside`, and `insideSince`, `entryGate` when inside | Valid today. Read-only: the scan row is the only write |

`PASS_OUT_FLAGGED`:
- `flag: "EXPIRED"` (+ `enteredAt`, `entryGate`): the open visit closed, the
  pass not valid today (`expired_at_exit`).
- `flag: "DUPLICATE_EXIT"` (+ `previousExitAt`, `previousExitGate`,
  `alsoExpired`): no open visit, and this pass left through a GATE 2 minutes
  ago or less. The app shows "Exit already recorded at hh:mm", not an error.
  An admin's close does not count.
- `flag: "NO_OPEN_ENTRY"` (+ `alsoExpired`): no open visit, no gate exit in
  the last 2 minutes.

Exit, in one transaction: the pass row is locked (`FOR NO KEY UPDATE`, so two
exits of one pass take turns), then ONE conditional `UPDATE pass_visit SET
exited_at = now() ... WHERE pass_id = $1 AND exited_at IS NULL`. With no row,
an exit row is inserted (`NO_OPEN_ENTRY` or `DUPLICATE_EXIT`). Of two exit
devices at once: one `PASS_OUT` (or `NO_OPEN_ENTRY`), the other
`DUPLICATE_EXIT`; both let out (tested, 20 rounds, 2 and 5 devices).

A 503 "Cannot verify" means the backend could not decide; the entry screen
then says "do not let in on this screen", the exit screen "do not let out".

---

## Admin: cash (Tout) (TOUT-1, TOUT-3, ADMIN only)

Tout gives the market batches of cash "slots"; one booth cash ticket uses one
slot. These routes only **count**: the backend reads the cash payments
themselves (`method` CASH, `status` SUCCESS, by `paid_at` on the database
clock).

**TOUT-3 (owner's decision 2026-12-16, option A): one pool, used oldest
first.** A payment is *counted* if it is booth cash for a **ticket** (CASH,
SUCCESS, `ticket_id` not null; pass cash never) with `paid_at` at or after the
first batch's moment. Counted payments are ranked by `(paid_at, payment id)`
(the id is a fixed tie-break, never shown). The batches, in order, cover the
ranks one after another (batch 1: ranks 1…size₁, batch 2: size₁+1…size₁+size₂,
…): the payment at rank p fills that **box**, shown `seq·n` ("3·5"). A rank
beyond every batch given is **over** (no box until the next batch gives one).
So a batch's boxes fill in order and a batch is full before the next one
starts. Derived on every read, never stored, no counter.

A cash payment's `paid_at` is its transaction's start, so two payments can be
saved in the other order: for a few seconds the box of the newest ticket can
still move one place. Earlier boxes and earlier days do not change. Nothing on the booth, entry, exit, ticket,
payment or scan routes changed, and none of them reads a Tout table: a full
batch, the warning or a lock on the Tout table never stops, delays or refuses a
cash payment. Every route is ADMIN only (an operator gets 403). Answers name a
batch by its number (`seq`) and carry no id, token or payment reference.
Amounts are integer kobo. Dates are Lagos dates (`lagos_date`, database clock).

Counting starts at the first batch's moment; cash taken before it is not
counted. The **running balance** = slots received − slots used since the first
batch: unused slots carry forward, and over-use shows as a negative balance.
The cap applies from the next batch. There is no pass-cash setting (TOUT-3): the
`include_pass_cash` columns stay in the database, unused.

The reads run with a 2-second lock timeout. If the Tout table is locked or
cannot be read, a read answers **503** "The Tout count is unavailable right now.
Cash payments are not affected; try again in a moment." Before the first batch,
every read answers 200 with `"message": "No batch recorded yet"`.

### `GET /admin/tout` → 200

```json
{
  "settings": { "batchSize": 50, "warnLeft": 10 },
  "message": null,
  "current": {
    "seq": 3, "size": 50, "includePassCash": false,
    "startedAt": "2026-12-15T09:12:03.000Z", "startedBy": "Ada Admin",
    "used": 41, "kobo": 2050000, "left": 9,
    "handedOver": null
  },
  "balance": { "received": 150, "used": 141, "left": 9 },
  "warning": { "level": "low", "text": "Ask Tout for a new batch: 9 left." }
}
```

- `current`: the latest batch. `used` and `kobo`: its **filled boxes** and
  their cash (oldest first, so `used` ≤ `size`); `left` = `size − used`.
  `includePassCash` is always false (TOUT-3: pass cash is never counted).
- `warning`: from the running balance: `low` when `balance.left ≤ warnLeft`;
  `used-up` at 0 or below ("Slots used up: N over. Ask Tout for a new batch.
  Cash is still taken."); otherwise null. A banner on this page only.
- Before the first batch: `current`, `balance` and `warning` are null and
  `message` is "No batch recorded yet".
- `handedOver` (also in the batches list): null, or
  `{ "at", "by", "count", "kobo", "after": { "count", "kobo" } }`: the snapshot
  stored when the mark was set (its filled boxes and their cash), and what the
  batch took after it (its filled boxes and cash now minus the snapshot).

### `GET /admin/tout/batches` → 200

`{ "message": null, "batches": [ … ] }`, newest first. Each batch as `current`
above, plus `history`: every mark and undo, oldest first,
`{ "action": "MARKED" | "UNDONE", "at", "by", "count", "kobo", "reason" }`
(`reason` for an undo only), read from the audit log.

### `GET /admin/tout/days?from=YYYY-MM-DD&to=YYYY-MM-DD` → 200

Day-wise cash (TOUT-2). Defaults: `to` = today (Lagos), `from` = 30 days
before it; at most 92 days (400 otherwise; 400 for a date that is not a real
`YYYY-MM-DD`, or `from` after `to`). **Every Lagos day of the range is listed**,
oldest first, with or without a batch; a day without cash has zeros.

```json
{ "message": null, "from": "2026-11-15", "to": "2026-12-15",
  "days": [
    { "date": "2026-12-10",
      "tickets": { "count": 31, "kobo": 1550000 }, "passes": { "count": 1, "kobo": 1500000 }, "total": { "count": 32, "kobo": 3050000 },
      "carriedIn": null, "received": null, "used": null, "usedKobo": null, "carriedOver": null },
    { "date": "2026-12-15",
      "tickets": { "count": 53, "kobo": 2650000 }, "passes": { "count": 0, "kobo": 0 }, "total": { "count": 53, "kobo": 2650000 },
      "carriedIn": 12, "received": 50, "used": 53, "usedKobo": 2650000, "carriedOver": 9 } ] }
```

`tickets`, `passes`, `total`: all cash taken that Lagos day (method CASH, status
SUCCESS, `lagos_date(paid_at)`): the same cash payments and filters as the
monthly cash, whatever the batches; `total` = tickets + passes.

The Tout fields are **null on every day before the first batch's Lagos day**
(and on every day while there is no batch): the page shows "—". From that day
on: `received`: the sizes of the batches started that day. `used` and
`usedKobo`: the counted cash tickets that day (cash before the first batch, and
pass cash, are in `total` but never in `used`). **`carriedOver = carriedIn +
received − used`**, and `carriedIn` is the day before's `carriedOver` (0 on the
first batch's day): computed, never typed or stored.

`message`: "No batch recorded yet" while there is no batch (the days are listed
all the same), otherwise null.

### `GET /admin/tout/months?year=YYYY` → 200

The 12 Lagos months of `year` (default: this year; 400 if not `20YY`):

```json
{ "message": null, "year": 2026,
  "months": [ { "month": "2026-12", "tickets": { "count": 812, "kobo": 40600000 }, "passes": { "count": 3, "kobo": 4500000 }, "tout": { "count": 812, "kobo": 40600000 } } ] }
```

`tickets` and `passes`: all cash of the month. `tout`: the counted cash
tickets (from the first batch's moment; never pass cash).

### `GET /admin/tout/day?date=YYYY-MM-DD` → 200 (TOUT-3)

One Lagos day of slots: the day page. `date` defaults to today (Lagos); 400 for
a date that is not a real `YYYY-MM-DD` or is after today.

```json
{ "date": "2026-12-15", "today": true, "firstDay": "2026-12-14", "asOf": "2026-12-15T17:40:12.000Z",
  "prev": "2026-12-14", "next": null, "message": null,
  "figures": { "carriedIn": 7, "received": 50, "used": 12, "usedKobo": 850000, "carriesOver": 45 },
  "batches": [
    { "seq": 2, "size": 50, "receivedThisDay": false, "usedBefore": 43, "usedThisDay": 7, "free": 0, "startedAt": "…", "startedBy": "Ada Admin" },
    { "seq": 3, "size": 50, "receivedThisDay": true, "usedBefore": 0, "usedThisDay": 5, "free": 45, "startedAt": "…", "startedBy": "Ada Admin" } ],
  "over": 0,
  "tickets": [
    { "slot": "2·44", "batch": 2, "box": 44, "overAtTheTime": false, "at": "…", "ticketNumber": "ZZ4K-8MNA",
      "vehicle": "Car", "operator": "Musa Ade", "kobo": 50000 } ],
  "warning": null }
```

- `figures`: `carriedIn` = slots given before the day − counted tickets before
  it; `received` = sizes of the batches started that day; `used`, `usedKobo` =
  the day's counted tickets; `carriesOver = carriedIn + received − used`
  (computed). The same numbers as that day's row of `/days`.
- `batches`: one strip per batch given by the day's end that had a free box
  when the day began, or was given that day, oldest first: its boxes filled
  before the day, on it, and free at its end (today: now).
- `over`: boxes short at the day's end (counted tickets with no box among the
  batches given by then) = `max(0, −carriesOver)`.
- `tickets`: the day's counted cash tickets in box order (oldest first): `slot`
  (null when over), `overAtTheTime` (no box when it was taken; a later batch may
  have given it one since: shown "over · later 4·1"), Lagos time `at`, the
  ticket number (not a credential), the vehicle type (the ticket's category
  snapshot), the booth operator's name, the amount. **No plate, payment
  reference, token or id.**
- `asOf`: the database clock at the answer (the printed sheet's "numbers as
  at"). `prev` / `next`: the day before (null on `firstDay`) and after (null
  on today).
- No batch: `message` "No batch recorded yet", `firstDay`, `figures` null,
  empty lists. A day before `firstDay`: `message` "Counting starts on
  <firstDay>, the day of the first batch from Tout.", `figures` null.
- `warning`: today only, as `GET /admin/tout`.
- Read-only; 503 "unavailable" as the other reads.

### `PATCH /admin/tout/settings` → 200

`{ "batchSize"?: 1–1000, "warnLeft"?: 0–1000 }`. Answers the two settings.
The cap applies from the next batch; `warnLeft` applies now. Audited
`SETTINGS_CHANGED` (target `site_setting`) with `toutBatchSize`, `toutWarnLeft`
before and after. 400 for a value out of range. TOUT-3: `includePassCash`, with
any value, is refused 400 "Pass cash is never counted for Tout: this setting no
longer exists." (nothing is changed).

### `POST /admin/tout/batches` → 201 (new) or 200 (repeat of the same key)

`{ "size"?: 1–1000, "idempotencyKey": "<1–100 characters>" }`. Records that Tout
gave a new batch (`size` defaults to the cap setting). Started on the database
clock, numbered in order, one at a time per site. Answers the batch (as in the
list). A repeat of the same key answers the same batch with 200: a double click
records one batch. Audited `TOUT_BATCH_STARTED` (`seq`, `size`). The
portal asks before the **first** batch: "Cash tickets from now on use these
slots; earlier cash is not counted."

### `PATCH /admin/tout/batches/:seq` → 200

`{ "size": 1–1000 }`. Corrects the **latest** batch's size (409 "Only the
latest batch's size can be corrected." for an older one; 404 for none). Audited
`TOUT_BATCH_SIZE_CHANGED` (`seq`, `size` from and to). Answers the batch.

### `POST /admin/tout/batches/:seq/handed-over` → 200

"Cash handed over to Tout" for the batch. Stores, in the same statement, the
batch's filled boxes and their cash at that moment (oldest first, TOUT-3) with
the admin and the time. 409 if it is already marked (a double click marks once).
Audited `TOUT_HANDED_OVER` (`seq`, `count`, `kobo`). Answers the batch.

### `POST /admin/tout/batches/:seq/handed-over/undo` → 200

`{ "reason": "<3–300 characters once trimmed>" }` (400 without one). Removes
the mark and its snapshot; the mark can be set again later (a new snapshot).
409 if the batch is not marked. Audited `TOUT_HANDED_OVER_UNDONE` (`seq`,
`reason`, and the undone `count` and `kobo`); the batch's `history` shows both.

---

## Admin: reports and the audit view (ADMIN only, read-only)

Sprint 5a. Every route here is `GET`, ADMIN only, and changes nothing. There
are no refunds, reversals or corrections anywhere.

### Shared rules

| Rule | Detail |
|---|---|
| Days | `from` and `to` are **Lagos days**, `YYYY-MM-DD`, inclusive, on the database clock. JSON: both optional (a missing one takes the other; none is today), at most **366 days**, `from <= to`, else 400 `A report covers at most 366 days.` |
| Attribution | Tickets by the Lagos day they were **issued**. Revenue by the Lagos day the backend recorded the payment **PAID** (`payment.paid_at`) |
| Revenue | **SUCCESS payments only.** DUPLICATE card payments (refund in the Paystack dashboard) and card payments cancelled at the booth are listed apart and **never counted** |
| Money | Integer kobo as JSON numbers. Counts and sums come from the database |
| People | `{ id, label }`; a deleted operator stays, labelled `"name (deleted)"` |
| Locations | `{ id, code, name }` |
| Payment reference | Our own reference (`QRP_...`, also Paystack's transaction reference for a card) **is shown** in the transaction detail's payments, the finance `duplicates` and `cancelled` lists and every finance CSV row, so the admin can find a payment in the Paystack dashboard and reconcile (T10, decided 2026-11-09). The audit view still does not show it |
| Never returned | A ticket token, a checkout URL, an access code, an authorization code, Paystack's payload, scanned text, an audit row's raw detail |
| Paging | `page` (from 1, default 1) and `pageSize` (1–200, default 50) on the list routes; anything else is 400 |
| Unknown query fields | 400 |

### CSV (`?format=csv`)

The transactions, incomplete, finance and audit routes also answer a CSV:

- `from` and `to` **both required**, at most **92 days** (about three months;
  Hardening H5); else 400 `A CSV covers at most 92 days (about three months).
  Choose a shorter range.`
- At most **1,048,575 data rows** (Excel's limit, 1,048,576 rows less the
  header). The rows are **counted first, with the CSV's own filters**, before
  any byte is sent; more is 400 (JSON, the usual error shape)
  `This range has 1,234,567 rows; a CSV holds at most 1,048,575 (the most Excel
  can open). Choose a shorter range, for example one month at a time.` The
  finance CSV counts its SUCCESS, DUPLICATE and cancelled rows. No other row
  cap. A CSV is never cut short.
- **Streamed** (Hardening H5): read by keyset paging, 5,000 rows at a time in
  the file's order, each batch written as soon as it is read, with
  back-pressure (the next batch waits until the client has taken the last).
  Memory stays flat whatever the range. Once the file has started the status is
  200; **a failure part-way aborts the connection** (no final chunk), so the
  client sees a failed download, never a short file that looks complete. The
  log line names the report, the rows sent and the error's class, never a
  value. A client that goes away stops the reading.
- Order: transactions and incomplete by issue time, then ticket id; finance
  SUCCESS payments by paid time, then payment id, followed by the DUPLICATE and
  cancelled rows; audit by time, then id.
- `Content-Type: text/csv; charset=utf-8`,
  `Content-Disposition: attachment; filename="qrpark-<report>-<from>-to-<to>.csv"`,
  `Cache-Control: no-store`.
- UTF-8 with a byte-order mark, CRLF line ends, a header row.
- Times are Lagos, `YYYY-MM-DD HH:MM`.
- Money in two columns: `Amount (NGN)` as `500.00` (from kobo by string work,
  no grouping) and `Amount (kobo)` as `50000`.
- **Formula injection:** a text cell starting with `=`, `+`, `-`, `@`, a tab or
  a CR gets a leading `'`. Amount and count cells are never changed.

### `GET /admin/reports/dashboard?day=YYYY-MM-DD` → 200

`day` is optional (today).

```json
{ "day": "2026-11-09",
  "tickets": { "issued": 120, "paid": 100, "unpaid": 20, "validated": 90, "inProgress": 25, "neverValidated": 5 },
  "revenue": { "cash": { "count": 60, "kobo": 3000000 }, "card": { "count": 40, "kobo": 2000000 },
               "transfer": { "count": 0, "kobo": 0 }, "terminal": { "count": 0, "kobo": 0 },
               "total": { "count": 100, "kobo": 5000000 } },
  "notRevenue": { "duplicate": { "count": 1, "kobo": 50000 }, "cancelled": { "count": 2, "kobo": 100000 } } }
```

`tickets` counts tickets issued that day (`inProgress`: not validated and still
valid; `neverValidated`: not validated, expired). `revenue` is the finance
total for that day.

### `GET /admin/reports/transactions` → 200 (or CSV)

Query: `from`, `to`, `page`, `pageSize`, and the optional filters

| Filter | Matches |
|---|---|
| `q` | the end of the ticket number, 3–8 characters (hyphen ignored), else 400 |
| `state` | `UNPAID`, `PAID` (paid, not validated, still valid), `VALIDATED`, `EXPIRED` (not validated, past `valid_until`) |
| `category` | category code on the ticket |
| `entryGate` / `booth` | location code (the entry gate that issued it / the booth that took the payment) |
| `method` | `CASH`, `CARD`, `TRANSFER` or `TERMINAL` (TERM-1), of the paying payment; else 400 |
| `operator` | user id: issued it, took the payment or validated it |

Newest first. A row (the ticket and what happened to it):

```json
{ "id": "uuid", "ticketNumber": "AB2C-D3EF", "categoryCode": "CAR", "categoryName": "Car", "feeKobo": 50000,
  "issuedAt": "...", "validUntil": "...", "state": "VALIDATED",
  "entryGate": { "id": "uuid", "code": "ENTRY_1", "name": "Entry 1" }, "issuedBy": { "id": "uuid", "label": "..." },
  "paymentMethod": "CASH", "paidAt": "...", "booth": { ... }, "paidBy": { ... },
  "validatedAt": "...", "exitGate": { ... }, "validatedBy": { ... } }
```

`state` is `VALIDATED`, else `EXPIRED` once past `valid_until`, else `PAID` or
`UNPAID`. Response: `{ from, to, page, pageSize, total, rows: [...] }`.

CSV columns: `Ticket, Issued (Lagos), Vehicle, Amount (NGN), Amount (kobo),
Entry gate, Issued by, State, Method, Paid (Lagos), Booth, Paid by, Validated
(Lagos), Exit gate, Validated by`.

### `GET /admin/reports/transactions/:id` → 200

`:id` is the ticket id. A malformed or unknown id is **404** `No ticket found`.

```json
{ "ticket": { "...": "a transactions row" },
  "payments": [ { "id": "uuid", "reference": "QRP_...", "method": "CARD", "provider": "PAYSTACK", "status": "ABANDONED", "amountKobo": 50000,
                  "createdAt": "...", "paidAt": null, "paystackPaidAt": null,
                  "booth": { ... }, "operator": { ... },
                  "cancelledAt": "...", "forced": false, "countedAsRevenue": false, "terminal": null } ],
  "scans": [ { "occurredAt": "...", "kind": "EXIT", "result": "VALID", "gate": { ... }, "operator": { ... } } ],
  "reprints": [ { "occurredAt": "...", "by": { ... } } ] }
```

Every payment attempt is listed (`countedAsRevenue` is true for SUCCESS only).
`cancelledAt` and `forced` come from the `PAYMENT_CANCELLED` audit (null if
not cancelled). `provider` (PAY-2) is `PAYSTACK` or `MONNIFY` for a card
payment, null for cash. `method` (TRANSFER-1) may be `TRANSFER`, or `ONLINE`
for a Monnify payment never confirmed.

TERM-1: a card terminal payment has `method` `TERMINAL`, `provider`
`PAYSTACK_TERMINAL`, and

```json
"terminal": { "terminalId": "...", "mode": "test", "lastSentAt": "...", "deliveredAt": "...", "sendAgainAt": ["..."] }
```

`lastSentAt` null: never sent to the terminal. `sendAgainAt`: each "Send
again" (from its audit rows). `forced: true` is "cancel anyway". Paystack's
request code, request id and offline reference are never returned.

### `GET /admin/reports/incomplete` → 200 (or CSV)

Tickets issued in the range and **not validated**: `IN_PROGRESS` while still
valid (today), `NEVER_VALIDATED` once expired. Grouped by issue day, entry
gate, paying booth (unpaid tickets under `"Unpaid (no booth)"`), issuing
operator and status.

```json
{ "from": "...", "to": "...",
  "groups": [ { "day": "2026-11-08", "entryGate": { ... }, "booth": null, "boothLabel": "Unpaid (no booth)",
                "operator": { ... }, "status": "NEVER_VALIDATED", "count": 3, "paidCount": 0, "unpaidCount": 3 } ],
  "totals": { "count": 3, "inProgress": 0, "neverValidated": 3 } }
```

CSV: one row per ticket. Columns `Ticket, Issued (Lagos), Status, Vehicle,
Amount (NGN), Amount (kobo), Entry gate, Issued by, Paid, Booth, Paid by`
(`Status` is `In progress` or `Never validated`).

### `GET /admin/reports/finance` → 200 (or CSV)

SUCCESS payments by the Lagos day they were recorded PAID. Each money value
is `{ count, kobo }`; each split is `{ cash, card, transfer, terminal, total }`
(`transfer`: TRANSFER-1; `terminal`: TERM-1, paid on a booth's card terminal,
money that settles to E-Parking Solution's Paystack business; both left out of
the examples below). `total` is the sum of the other four. Payments on the attention list
are never SUCCESS, so never in any figure here.

```json
{ "from": "...", "to": "...",
  "total": { "cash": { ... }, "card": { ... }, "total": { ... } },
  "byDay": [ { "day": "2026-11-09", "cash": { ... }, "card": { ... }, "total": { ... } } ],
  "byBooth": [ { "booth": { ... }, "cash": { ... }, "card": { ... }, "total": { ... } } ],
  "byOperator": [ { "operator": { ... }, "cash": { ... }, "card": { ... }, "total": { ... } } ],
  "duplicates": [ { "reference": "QRP_...", "ticketNumber": "...", "amountKobo": 50000, "paystackPaidAt": "...", "provider": "PAYSTACK",
                    "booth": { ... }, "operator": { ... }, "note": "Not revenue: refund it in the Paystack dashboard." } ],
  "cancelled": [ { "reference": "QRP_...", "ticketNumber": "...", "amountKobo": 50000, "cancelledAt": "...", "forced": false, "provider": "PAYSTACK",
                   "booth": { ... }, "operator": { ... } } ] }
```

PASS-1: every figure above is TICKETS only (as before). Passes are summed
separately, with the same range:

```json
{ "passes": { "cash": { ... }, "card": { ... }, "transfer": { ... }, "total": { ... } },
  "passCashByAdmin": [ { "admin": { "id": "uuid", "label": "Admin" }, "cash": { "count": 3, "kobo": 4500000 } } ],
  "combined": { "count": 15, "kobo": 5340000 } }
```

`combined` is tickets' `total.total` plus `passes.total`, in whole kobo. No
pass payment is in `byBooth`, `byOperator`, `byDay`, the analytics or the CSV.

PAY-2: each duplicate and cancelled row names its `provider`; the note and
the CSV's forced-cancel note name that gateway ("refund it in the Monnify
dashboard" for a Monnify duplicate). `paystackPaidAt` is null for Monnify.
TERM-1: for a card terminal payment the note says "refund it in the E-Parking
Solution Paystack dashboard", the CSV's forced-cancel note "Cancelled anyway:
Paystack or the terminal did not answer", and `paystackPaidAt` is null.

`byDay` lists every Lagos day from `from` to `to`, oldest first, a day with no
payment at `{ "count": 0, "kobo": 0 }` (UI-1); its days add up to `total`.
The CSV is unchanged: it lists payments, not days.

Analytics (UI-1), JSON only, all summed by the backend in whole kobo on Lagos
days and hours:

```json
{ "trend": { "bucket": "day", "buckets": [ { "start": "2026-11-01", "end": "2026-11-01", "cash": { ... }, "card": { ... }, "total": { ... } } ] },
  "byHour": [ { "hour": 0, "cash": { ... }, "card": { ... }, "total": { ... } } ],
  "byCategory": [ { "category": { "code": "CAR", "name": "Car" }, "cash": { ... }, "card": { ... }, "total": { ... } } ],
  "previous": { "from": "2026-10-20", "to": "2026-10-31", "total": { "cash": { ... }, "card": { ... }, "total": { ... } } },
  "kpis": { "averageKobo": 73333, "bestDay": { "day": "2026-11-07", "total": { "count": 8, "kobo": 340000 } },
            "busiestHour": { "hour": 10, "count": 21 } } }
```

- `trend.bucket` is chosen from the range: `day` up to 31 days, `week` up to
  120, `month` beyond. Buckets cover the range exactly, oldest first; a week
  runs Monday to Sunday and a month from its 1st, the first and last clipped
  to the range. Every bucket is listed, a quiet one at zero; they add up to
  `total`.
- `byHour`: all 24 Lagos hours (0-23) of `paid_at`, zeros included; they add
  up to `total`.
- `byCategory`: by the ticket's vehicle-type snapshot (`category_code`; the
  name is the latest issued under that code), largest revenue first. Only
  types with a payment in the range.
- `previous`: the same number of days ending the day before `from`, and its
  totals.
- `kpis.averageKobo`: `total.total.kobo / total.total.count`, rounded half up
  to whole kobo; `null` with no payment. `bestDay`: the day with the most
  revenue (earliest on a tie); `busiestHour`: the hour with the most payments
  (earliest on a tie); each `null` with no payment.

The Dashboard (`/admin/reports/dashboard`) does not compute these.

`byBooth` and `byOperator` are what the Finance page compares with the
physical cash. `duplicates`: DUPLICATE card payments whose Paystack paid time
(else their last update) is in the range. `cancelled`: card payments cancelled
at the booth in the range and still ABANDONED (one that Paystack later settled
is revenue, not listed here). Neither is a refund or a correction: they are
shown, with their reference, so they can be handled off-system in the Paystack
dashboard. TRANSFER-1: each duplicate and cancelled row also names its
`method` (`CARD`, `TRANSFER`, `TERMINAL`, or `ONLINE` for a cancelled Monnify payment);
the CSV's Method column is that method.

CSV: one row per payment. Columns `Time (Lagos), Ticket, Method, Status,
Counted as revenue, Amount (NGN), Amount (kobo), Booth, Operator, Reference, Note`
(`Status` `SUCCESS`, `DUPLICATE` or `CANCELLED`; `Counted as revenue` is `yes`
for SUCCESS only).

### `GET /admin/audit` → 200 (or CSV)

Query: `from`, `to`, `page`, `pageSize`, `action` (an audit action, else 400),
`actor` (a user id, else 400). Newest first.

```json
{ "from": "...", "to": "...", "page": 1, "pageSize": 50, "total": 1,
  "rows": [ { "id": "uuid", "occurredAt": "...", "action": "CATEGORY_PRICE_CHANGED",
              "actor": { "id": "uuid", "label": "..." }, "targetType": "category",
              "detail": [ { "field": "code", "value": "CAR" }, { "field": "priceKobo", "from": 50000, "to": 60000 } ] } ] }
```

`detail` is an **allow-list** per action, never the raw JSON: scalars only
(text at most 200 characters), a change as `{ field, from, to }`.

| Action | Fields shown |
|---|---|
| `CATEGORY_CREATED` | code, name, priceKobo |
| `CATEGORY_UPDATED` | code, name, isActive |
| `CATEGORY_PRICE_CHANGED` | code, priceKobo |
| `SETTINGS_CHANGED` | displayName, paymentWindowMinutes, transferWindowMinutes (TRANSFER-1; shown since PASS-1), receiptOrgName, receiptContactLine, passMinAmountKobo (PASS-1), toutBatchSize, toutWarnLeft (TOUT-1; toutIncludePassCash only in rows before TOUT-3) |
| `GATE_CREATED` | code, name, direction |
| `GATE_UPDATED` | code, name, isActive |
| `USER_CREATED` | username, role, gateCode |
| `USER_UPDATED` | username, name, role, gateCode, isActive |
| `USER_DELETED` | username, role |
| `USER_PASSWORD_RESET` | username |
| `TICKET_REPRINTED` | ticketNumber, issuedBy (username only) |
| `PAYMENT_CASH_CONFIRMED` | ticketNumber, amountKobo (**not** the payment reference) |
| `PAYMENT_CANCELLED` | ticketNumber, forced |
| `LOGIN_THROTTLED` | scope (`pair`, `user` or `ip`), failures, windowMinutes, blockedSeconds. `actor` is null |
| `PAYMENT_ATTENTION_HANDLED` | reference, reason, note (TRANSFER-1; shown since PASS-1) |
| `CUSTOMER_CATEGORY_CREATED` / `_UPDATED` | code, name, allowedMonths (as text "1, 3, 6, 12"), receiptRequired (UPDATED: also isActive) |
| `PASS_RECEIPT_UPLOADED` | contentType, sizeBytes |
| `PASS_RECEIPT_VIEWED` | plate |
| `PASS_CREATED` | plate, holderName, customerCategory, months, amountKobo |
| `PASS_AMOUNT_SET` | plate, periodSeq, amountKobo (a change as from/to) |
| `PASS_RENEWAL_OPENED` | plate, periodSeq, months, amountKobo |
| `PASS_CASH_CONFIRMED` | plate, periodSeq, amountKobo, startDate, endDate (**not** the payment reference) |
| `PASS_STICKER_PRINTED` | plate, printCount (**never** the QR token) |
| `PASS_CANCELLED` | plate, reason |
| `PASS_VISIT_CLOSED` | reason (PASS-3; the target is the visit) |
| `PASS_LINK_SENT` | plate, periodSeq, amountKobo, expiresAt, replaced (PASS-2; **never** the link's token or its hash) |
| `PASS_LINK_REVOKED` | plate, periodSeq, reason (`ADMIN`, `EMAIL_FAILED` or `CANCELLED`), note |
| `PASS_ONLINE_PAID` | plate, periodSeq, amountKobo, method, reference, startDate, endDate |
| `PASS_RECEIPT_EMAIL_RESENT` | plate, periodSeq (PASS-2b; never the address or the text) |
| `TOUT_BATCH_STARTED` | seq, size, includePassCash (TOUT-1; a batch by its number, never its id) |
| `TOUT_BATCH_SIZE_CHANGED` | seq, size (from/to) |
| `TOUT_HANDED_OVER` | seq, count, kobo (the snapshot) |
| `TOUT_HANDED_OVER_UNDONE` | seq, reason, count, kobo (the undone snapshot) |

CSV columns: `Time (Lagos), Action, By, Details` (the allowed fields as
`field: value; field: from -> to`).
