# QR Parking

QR-ticket parking for Garki International Market's festive season. A small,
standalone app that runs until the full E-Parking system is live. One QR
ticket per vehicle, three jobs:

1. **Entry**: the entry operator picks the vehicle category; the backend
   creates the ticket at once (UNPAID, the category's price snapshotted on it,
   valid until the end of the day in Africa/Lagos) and the app prints the QR.
2. **Payment booth**: the payment operator scans the ticket and takes **cash**
   (one "Confirm ₦N cash received" tap) or **card** (Paystack checkout). The
   ticket becomes PAID only on that cash confirmation or on Paystack's
   confirmation.
3. **Exit**: the exit operator scans the same QR once. Only a PAID ticket,
   not yet validated and issued today, is let out; a second scan says
   "Already used".

Every operator can also **check** a ticket (read-only). `docs/01-flow.md` is
the master reference for behaviour.

## Parts

- `backend/`: NestJS + Prisma + PostgreSQL + Redis. The API and all rules.
- `admin/`: Next.js + Tailwind Admin Portal (ADMIN only).
- `android/`: one Kotlin app, Android 10+. The mode comes from the account's
  job: Entry (Sprint 4a), Booth (4b: cash, card by Paystack's checkout inside
  the app, cancel) and Exit (4c: Validate, one request at a time). Check works
  in every mode. Release builds are signed with your own key: see
  `android/BUILDING.md`. CI runs the Android JVM tests.

## Docs

`CLAUDE.md` holds the build rules and locked decisions. `docs/` has the flow
(`01-flow.md`), scope, sprints, known issues, `schema.md` (every table) and
`api.md` (every endpoint).

## Run locally

```bash
docker compose up -d                 # Postgres on 5433, Redis on 6380
cd backend && npm ci
cp .env.example .env                 # then fill in the values (see below)
npx prisma migrate deploy
npm run build && npm run seed:site && npm run seed:test-data
npm run start:dev                    # http://localhost:3000/health
```

`backend/.env` is ignored by git and is the only place local values live:
`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `SITE_CODE` (a test site's code
must end in `-test`), `SITE_NAME`, and for seeding only the `SEED_*` variables
(`SEED_ADMIN_USERNAME`, `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_NAME`, and the
operators' `SEED_ENTRY_PASSWORD`, `SEED_BOOTH_PASSWORD`, `SEED_EXIT_PASSWORD`;
12+ characters, not an obvious choice). Delete them once seeding is done.
Paystack: see Secrets.

### Seeds

- `npm run seed:site` creates the site, its settings and the first admin
  (from `SEED_ADMIN_USERNAME` / `SEED_ADMIN_PASSWORD`). It never changes what
  exists.
- `npm run unthrottle -- <username>` clears a username's sign-in throttle
  counts (Hardening H1). On the server it runs inside the api container (see
  `docs/07-deploy-digitalocean.md`); else wait out the 15 minutes or reset the
  password in the portal.
- `npm run seed:test-data` (test sites only) adds TEST categories and prices,
  the locations `ENTRY_1`, `BOOTH_1`, `BOOTH_2` and `EXIT_1`, and one account
  per job:

  | Username | Job | Location |
  |---|---|---|
  | `entry-1` | ENTRY_OPERATOR | `ENTRY_1` |
  | `booth-1` | PAYMENT_OPERATOR | `BOOTH_1` |
  | `exit-1` | EXIT_OPERATOR | `EXIT_1` |

  Each password comes from its `SEED_*` variable (Sprint 6a): a missing, short
  or obviously weak one is refused before anything is written. It is stored
  only as its hash and printed nowhere. A second run creates nothing and never
  changes an existing account's password. On the server both seeds run in the
  compose `seed` service (`docs/07-deploy-digitalocean.md`).

All prices in the seeds are TEST VALUES until Garki's real categories and
prices are confirmed.

### Tests

Tests need a separate database whose name ends in `_test`; they refuse any
other. Paystack, Monnify and the card terminals are fakes in every test. Use
throwaway containers on ports of their own (never 5433: another project's
database may be listening there):

```bash
docker run -d --rm --name qrpark-test-pg -e POSTGRES_USER=qrpark -e POSTGRES_PASSWORD=qrpark -e POSTGRES_DB=qrpark_test -p 127.0.0.1:5544:5432 postgres:16-alpine -c max_connections=300
docker run -d --rm --name qrpark-test-redis -p 127.0.0.1:6444:6379 redis:7-alpine
DATABASE_URL=postgresql://qrpark:qrpark@127.0.0.1:5544/qrpark_test npx prisma migrate deploy
DATABASE_URL=postgresql://qrpark:qrpark@127.0.0.1:5544/qrpark_test REDIS_URL=redis://127.0.0.1:6444 npm test
docker stop qrpark-test-pg qrpark-test-redis
```

### Admin Portal and Android

Admin Portal: `cd admin && npm ci && npm run dev -- -p 3001` (the backend
keeps port 3000). The portal calls the backend from its own server at
`QRPARK_API_URL` (default `http://localhost:3000` in development only): a
server-only variable, never `NEXT_PUBLIC_`, because the browser never talks to
the backend. **In production it must be set to an `https://` address**: otherwise
`next start` refuses to start (and every backend call refuses), naming the
variable (Hardening H3). A production build does not need it.
`QRPARK_CLIENT_ADDRESS_SECRET` must hold the same value (32+ characters) in the
portal and the backend (`admin/.env.example`, `backend/.env.example`): the
portal signs the browser's address with it, so the sign-in throttle counts each
browser and not the portal (T13). Without it the portal's own address is counted. Only
ADMIN accounts sign in. `npm test` runs the portal's rule tests and source
scan; `npm run build && npm start -- -p 3001` runs it as in production
(Secure `__Host-` cookies).

Reports and CSV downloads (Hardening H5): a report page covers up to 366
Lagos days, a CSV up to 92 (about three months). A CSV holds at most 1,048,575
rows, the most Excel opens; the backend counts the rows first and refuses a
bigger file with the count (choose a shorter range). The CSV is streamed: the
backend reads 5,000 rows at a time and the portal passes the bytes on as they
come, so neither holds the whole file and a three-month export needs no more
memory than a day's. If something fails part-way, the download is broken off rather than
delivered short.

Android: see `android/BUILDING.md` (JDK 21, Gradle 8.9). The debug APK is
`qrpark-<version>-debug.apk` in the private APK folder outside the repo
(`qrpark.apkDir`, default `C:\Dev\private-apks`; never deleted); it talks to
the backend at `http://10.0.2.2:3000` from the emulator.

## Secrets

Nothing secret is ever committed: no keys, passwords or tokens. `.env` is
ignored by git; `.env.example` lists the variables with empty values.
Paystack test keys only, until go-live is approved: put your `sk_test_` key
in `backend/.env` as `PAYSTACK_SECRET_KEY` yourself. The backend refuses to
start with any other key (live or restricted), and the tests never use the real one.
The card terminals have their own key and mode, `PAYSTACK_TERMINAL_KEY` and
`PAYSTACK_TERMINAL_MODE` (`docs/08-secrets-and-go-live.md`); leave the key empty locally.
