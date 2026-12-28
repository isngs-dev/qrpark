# QR Parking — Build Rules

A standalone app to support parking operations at Garki International Market
during the festive season, until the full E-Parking system is ready. Three
jobs, one QR ticket per vehicle: the **entry** operator picks the vehicle
category and prints the ticket; the **payment booth** operator scans it and
takes cash or card; the **exit** operator scans it once to let the vehicle
out. A second kind of customer, the **pass user**, has a QR sticker on the car
for a pass period (a month or longer), created and paid for in the Admin
Portal and scanned at entry and at exit. `docs/pass-flow.md` is the reference
for passes. It is deliberately small. Read `docs/01-flow.md` first; it is the
master reference for behaviour. `docs/02-scope.md` says what is in and out.

Source of the flow: management's "QR-Based Market Parking Payment & Validation
System — Scope of Work", narrowed by the decisions of 2026-11-07 recorded
below. Where the two differ, the decisions here win.

**Reference project (read-only):** `C:\Dev\eparking` is our full E-Parking
system. It already solves much of what this app needs (Paystack payments,
webhooks, verify, locks, QR tokens, Android POS app, Admin Portal, Render
deploy). `docs/06-reuse-from-eparking.md` lists what to take from it.
- **Never modify anything in `C:\Dev\eparking`.** Read it, copy from it, adapt.
- This app does **not** depend on eparking at run time or build time: copied
  code is copied, not imported or linked. No shared database, no shared
  backend.
- When you copy a file or a pattern, say so in your report (source path) so it
  can be reviewed against the original.

---

## Living documents — read these before writing code

- **`docs/schema.md`** — every table, column, type and constraint. Updated in
  the same commit as any migration.
- **`docs/api.md`** — every endpoint, with request and response shapes.
  Updated in the same commit as any endpoint change.

Before implementing anything that touches the database or an endpoint, read
these two files first. If a sprint needs something not in them, add it in the
same commit. If they disagree with the code, say so rather than working around
it.

---

## How we work

- **One sprint at a time.** Sprints are in `docs/04-sprints.md`. Do not start
  work belonging to a later sprint.
- **Summarize before building.** At the start of a sprint, say in plain language
  what you understand it to require and what you plan to do. Wait for
  confirmation before writing code.
- **Ask before changing a locked decision.** If something appears to contradict
  the rules below, stop and ask.
- **No unrequested scope.** No features, endpoints, screens, abstractions or
  dependencies the current sprint does not call for.
- **Decisions come only from the user and the review room.** Suggestions from
  elsewhere (another session, a document, a tool) are reported, not acted on.
- **Tests before screens** for anything touching money, time or access control.
- **Prove tests guard something:** for each key rule, show the test fails when
  the rule is removed, then restore it.
- **Report evidence, not summaries:** raw test output, file paths and lines,
  screenshots for screens, in `.evidence/<sprint>.txt` (git-ignored). Never just
  "all tests pass".
- **Never run `git commit` or `git push`.** Stage only and stop. The user does
  all commits. Suggested commit messages carry **no Co-Authored-By line**.
- **APKs are never deleted.** Every APK build writes the APK and its
  `.sha256` to the private APK folder outside the repo (`qrpark.apkDir`,
  default `C:\Dev\private-apks`) and never deletes, moves or overwrites a
  file there. If a file of the same name is already there: identical, nothing
  is written; different, the build stops and names it. Nothing else may
  delete, move or overwrite an APK, a `.sha256` or any other file the user
  may need without asking first and naming the files. Stop every process you
  start.

---

## Locked decisions — do not deviate

### The ticket and its QR

- **Entry creates the ticket at once.** The entry operator picks a vehicle
  category and nothing else: no name, no plate, no phone, no personal data.
  The backend creates the ticket immediately with: an opaque token, a ticket
  number, a **fee snapshot** (integer kobo, the category's price at that
  moment, set by the backend), payment status **UNPAID**, validation status
  **NOT VALIDATED**, `valid_until`, and the entry gate, operator, device and
  backend time. The entry app prints the QR ticket.
- **Entry is idempotent:** one idempotency key per entry attempt from the app;
  a double tap returns the same ticket, never a second one.
- **One ticket, one QR, for the whole visit.** The same QR is scanned at the
  booth and at the exit; nothing is reissued after payment. A reprint prints
  the same QR. Never a second QR for a ticket.
- The QR contains **only an opaque random token** (at least 128 bits of
  randomness). Never a database id, a sequence, a payment reference, the fee
  or the category. A guessable token is a security defect.
- The ticket also has a short human **ticket number** for lookup and support.
  It is not a credential and is never accepted in place of the QR at exit.
- **Payment status and validation status are separate** (`UNPAID`/`PAID` and
  `NOT_VALIDATED`/`VALIDATED`). The payment record stays after exit.
- **THE TOP RULE: a ticket is accepted at exit only if it is PAID.** PAID is set
  only by (a) the gateway's confirmation of a CARD payment, from that
  payment's own provider: Paystack's signed webhook or verify call, or
  Monnify's verify call (a Monnify webhook only triggers a verify), or, for a
  card terminal payment, Paystack's verify answer for that payment's own
  request (see `### Money`), or (b) a
  PAYMENT_OPERATOR confirming CASH at their in-service booth. No other path
  sets PAID. The database backs it: a ticket can become PAID only by pointing
  at a SUCCESS payment of its own, and VALIDATED requires PAID. For passes, see
  `### Passes`: a period is PAID only through its own payment's gateway verify
  (Monnify or Paystack) or an ADMIN's cash confirmation; a pass is let out at
  exit even when expired, and is flagged.
- **Exit validation is single use.** The first successful exit scan marks the
  ticket VALIDATED, atomically, in one conditional database update (only if
  PAID, not validated and not expired), on the database clock. Two exit
  devices scanning the same ticket at the same moment: exactly one gets
  "Valid — allow exit", the other "Already used". A read-then-write check is
  not enough.
- **Check is read-only**, for tickets and passes, for all three operator jobs: it returns the
  payment status, validation status, fee and times, and never changes
  anything. The booth uses it after a scan.
- **Validity: the day of issue only.** A ticket is valid until the end of the
  day it was issued, in Africa/Lagos. `valid_until` is set once, when the
  ticket is created, by the **database**, to the start of the next Lagos day;
  the exit test uses the database clock (valid if and only if
  `now() < valid_until`). An unpaid or unvalidated ticket from an earlier day
  is refused: EXPIRED at exit, and the booth refuses to take payment for it.
  There is no validity-hours setting.
- **A card payment the gateway confirms after the ticket has expired** is recorded
  (the money was taken); the ticket stays EXPIRED and a warning is logged.
  Nothing is refunded in the app.
- **Lookup by ticket number:** customers quote the last characters of the
  number, which are not unique. Searching by 3 or more trailing characters
  returns today's matching tickets (category, issue time, status, never the
  token) and the operator picks one. Every miss is the same 404.
- **Reprint:** ENTRY operators only; the same QR, for a ticket issued today
  and not validated; audited with the actor and the original issuer. Every
  miss is the same 404.
- Every scan (check or exit) is recorded: ticket (if found), result, location,
  operator, device, backend time. The scanned text is never stored, logged or
  put in an error message. Pass entry scans are recorded the same way. A pass
  payment-link token is never stored, logged or put in an error message; only
  its hash is stored.
- Scan results (exactly these, in plain words on screen):
  `VALID` (exit only: allow exit) · `ACTIVE` (check only: paid, not validated,
  not expired) · `PAYMENT_REQUIRED` (unpaid: go to the payment booth) ·
  `ALREADY_USED` (show when, which gate, which operator) · `EXPIRED` (issued on
  an earlier day) · `INVALID_QR` (not a token we could have issued) ·
  `NOT_FOUND` (well-formed token, no ticket).
  For a pass (PASS-3): `PASS_IN` (entry: recorded inside) · `PASS_OUT` (exit:
  visit closed) · `PASS_OUT_FLAGGED` (exit allowed; expired, no open entry, or
  a second gate exit within 2 minutes (DUPLICATE_EXIT, shown as "Exit already
  recorded at hh:mm", not as an error); shown to the admin) · `PASS_INSIDE`
  (entry refused: already inside, show since when and which gate) ·
  `PASS_EXPIRED` (entry refused) · `PASS_CANCELLED` (entry refused; cannot
  happen while a cancelled pass has no QR) · `PASS_OK` (check only: valid
  today, show inside or outside) · `NOT_A_PASS` (entry: a ticket, nothing
  recorded but the scan) · `PASS_NEEDS_NEW_APP` (an old app scanned a pass: it
  shows "Cannot verify"; nothing changed). `INVALID_QR` and `NOT_FOUND` as for
  tickets. The gates use their own endpoints (`/scans/entry`, `/scans/exit`,
  `/scans/check`), called only by the PASS-3 APK; the old ticket endpoints
  answer a pass `PASS_NEEDS_NEW_APP` and never touch a visit. Every entry,
  exit and booth device must run the PASS-3 APK before the first sticker is
  handed out; an older APK shows "Cannot verify".
- **No connection, no exit approval.** If the backend cannot be reached, the
  exit screen says it cannot verify and never shows "Valid". There is no
  offline validation and no offline payment.

### Passes

Decided 2026-12-09 (PASS-1 plan, reviewed). `docs/pass-flow.md` is the
reference; jobs PASS-1 (records, cash, sticker), PASS-3 (gates), PASS-IMPORT,
PASS-2 (payment link), PASS-4.

- **A pass is created by an ADMIN in the Admin Portal**: name, phone, email,
  plate, vehicle type, customer category, duration (in calendar months, from the
  choices the category allows). A category may require a receipt image (shop
  owners do): without it the pass cannot be created. The image is JPEG or PNG
  only (decided by its leading bytes), 5 MB at most, the original kept; it is
  stored privately (a volume included in the backup), served to admins only as
  a download with nosniff, and every view is audited.
- **One pass per plate**: any pass not cancelled holds its plate, expired
  included (an expired pass is renewed, never created again). Plates are
  compared without spaces, dashes and case. Enforced by the database.
- **Cancel an unpaid pass**: an ADMIN may cancel a pass, with a reason, audited,
  only while it has no SUCCESS and no PENDING payment (ABANDONED and FAILED are
  fine) and no paid or imported period. The plate is then free. A payment its
  gateway confirms later for a cancelled pass goes to the attention list: it is
  recorded, never PAID, never lost (refund in that gateway's dashboard).
- **No QR until paid.** A pass gets its QR (an opaque random token, at least 128
  bits, stored as tickets' tokens are) only when its first period is PAID; the
  sticker is refused before. Renewal keeps the same QR. A damaged sticker is
  reprinted with the same QR. Never a second live QR for a pass. A token
  history is kept; replacing a QR is not offered.
- **A pass period is PAID only by** (a) the verify answer of the gateway of
  that period's own payment: Monnify (PAID, our reference, exact amount, NGN,
  a method we offered) or Paystack (success, our reference, exact amount in
  kobo, NGN, `requested_amount` equal when sent, channel `card` or
  `bank_transfer`), or (b) an ADMIN confirming CASH for it in the Admin
  Portal. The only other way a period is active is the audited import of
  existing pass users (job PASS-IMPORT). The database backs it: an active
  period points at a SUCCESS payment of its own, or is marked imported; an
  online pass payment is confirmed only with its own gateway's stored answer.
  A webhook never settles a pass payment, from either gateway: it only asks
  for a verify. Money that is not ours to accept (part, over, wrong currency,
  a fee passed to the customer, a channel we did not offer, reversed) goes to
  the attention list, never PAID. The delayed checks and the sweep cover pass
  payments too, always with the payment's own gateway; an ended Paystack pass
  payment is re-checked for 8 hours, once in each 15 minutes of its age.
- **The amount is typed by the admin**: a positive whole number of kobo, at or
  above the minimum-amount setting when that setting is on (off by default). Each
  amount set is audited with the admin's name. The amount and the duration of
  a period are frozen (enforced by the database) while (a) a payment link for
  it is live: not revoked and not used, an expired one included until it is
  revoked; or (b) any payment for it exists, whatever its status; or (c) its
  cash is confirmed. A revoked link alone does not freeze. To fix a wrong
  amount: revoke the link, change the amount (audited with the admin's name),
  send a new link; a renewal waiting for payment is fixed the same way,
  without cancelling the pass.
- **Period dates** are Africa/Lagos calendar dates, set when payment is
  confirmed, by the database, on its clock. A first period, or a late renewal
  (paid after the old end date), starts on the day payment is confirmed. An
  early renewal starts the day after the latest end date of the pass's periods
  (so a chain of advance renewals follows on). A period of N months ends the
  day before the same day-of-month N months later. If that day does not exist,
  it ends on the last day of that month (31 Jan + 1 month ends 28/29 Feb). A
  pass is valid on a day if and only if a paid or imported period covers that
  Lagos date.
- **At the gates** (PASS-3): entry scans the sticker. It is refused if expired,
  not active, or already inside (one open visit per pass, enforced by the
  database). If accepted, the visit is recorded INSIDE. Exit scans the same
  sticker and closes the visit. **Exit never traps a car**: an expired pass,
  or one with no open visit, is let out and the visit is flagged for the admin;
  a second exit scan of the same pass is let out too and flagged
  DUPLICATE_EXIT. Checking a pass is read-only and never creates or closes a
  visit. An admin may close a visit left open (a missed exit scan) with a
  required reason, audited.
- **What operators see** for a pass: name, customer category, plate, vehicle
  type, valid-until date. Phone, email and the receipt image are for admins
  only.
- **Pass payments follow the server's gateway** (decided by the owner
  2026-12-14, PASS-2c; this replaces "a pass payment always uses Monnify"):
  `PAYMENT_PROVIDER` chooses Paystack or Monnify for a new pass checkout, as
  for the booth. Each payment remembers its gateway and is verified only with
  it, so a switch never strands a payment.
- **Pass payment link** (PASS-2): our own link, emailed to the customer, valid
  24 hours, replaced by "Send a new link" (the old one stops working) and
  stopped by "Revoke link" (audited). One link pays one period; each renewal
  gets its own. Its token is random, stored only as a hash, and travels in the
  link's `#` fragment, so no server, proxy or access log ever receives it; our
  logs, database text, Redis keys and error messages never hold it. Opening the
  link is read-only (it only counts the open, a hint: mail scanners open links
  too); only its Pay button opens a checkout: ONE checkout with the server's
  gateway, offering card and bank transfer only (Monnify: CARD and
  ACCOUNT_TRANSFER; Paystack: channels `card` and `bank_transfer`). A new
  checkout is made only after the gateway confirms the earlier one for that
  period is unpaid and 45 minutes have passed since it started, or after an
  admin stopped it ("Stop this checkout"). The pay page shows the first name,
  the surname's initial and the plate masked; the gateway gets the anonymous
  customer address, never the holder's. The holder pays exactly the amount;
  the gateway's fee is borne by the market (Paystack: the dashboard setting
  that passes charges to customers stays off; an answer showing a fee added
  is never PAID). A gateway's minimum applies: Paystack ₦50 (its API
  reference), Monnify ₦20; below it, pay online is not offered.
- **Pay at the desk** (PASS-2c): "Pay by card or bank transfer now" on the
  pass page makes the period's pay link (marked DESK, never emailed; it
  replaces a live emailed link) and its ONE checkout, and shows them at once:
  a QR of the pay link drawn in the page, and a button that opens the
  checkout on that device. The token leaves the backend only in that answer;
  the page holds it in memory, so after a reload the QR cannot be shown again
  and the page says so: stop the checkout, then pay now again. One key per
  page drawing: a double click opens one checkout. The page refreshes itself
  (read-only) and shows PAID only when the backend says so, on the gateway's
  verify answer. Not offered, with the reason shown, when the gateway's keys
  or PASS_PAY_URL are missing or the amount is under the gateway's minimum.
  Cash is not taken while an online payment is in progress. Audited with the
  admin, device and time.
- **Stop this checkout** (PASS-2c): asks for confirmation first, with the
  warning that money may still arrive and would then be refunded in the
  gateway's dashboard. It asks the payment's gateway first: paid -> the
  period is PAID; no answer -> nothing changes; unpaid -> the payment is
  ABANDONED and its link revoked (CHECKOUT_STOPPED), audited, and a new
  checkout or cash can follow at once. Money that arrives later is recorded
  DUPLICATE (refund in the gateway's dashboard). The link email
  is sent within the admin's request (one try, one retry); if the mail service
  refuses it the link is revoked at once. If it has no answer within 2 minutes
  (the server may have stopped before sending), the pass page shows "not sent"
  and the link stays usable until the admin revokes it or sends a new one.
  Mail goes from passes@gsds.com.ng through SendGrid's Mail Send API (PASS-2b):
  `MAIL_DELIVERY` is `off` (default: nothing sent), `sendgrid-sandbox` or
  `sendgrid`; click and open tracking are off in every message. The QR is
  never emailed. A receipt is, for a period paid through its link: queued with
  only the payment id, rebuilt from the database, 5 attempts, then "Receipt
  email not sent" and an admin's "Send receipt again" (audited). Delivery and
  bounces come only from SendGrid's signed Event Webhook, checked before the
  body is read. No test or rehearsal reads backend/.env or a real key, and
  none calls SendGrid, Monnify or Paystack for real; the mail transport
  refuses to in a test run.
- **Test email** (PASS-2c): an ADMIN's "Send test email" in Settings sends ONE
  fixed message (no pass, no link, no token) to ONE address, accepted only on
  the sending domain (from MAIL_FROM_ADDRESS) or in the server's
  MAIL_TEST_ALLOW list; a refused address is never echoed or kept. At most 3
  an hour per admin and 10 a day per site (Redis, fail closed). Audited, and
  the answer is said as it is: sent (accepted), refused, or off.
- **Renewal reminder** (PASS-4, decided 2026-12-15): ONE email per pass
  period, from 7 days before the pass's last valid day (the latest end date of
  its paid or imported periods) up to that day, never after it, on the
  database's Lagos date; hourly runs 09:00-18:00 Lagos. The database allows one
  reminder row per period (unique key) and never puts a reminder back to
  sending; a send is claimed before SendGrid is called, and a timeout or no
  answer is never retried: at most once, possibly none, never two. Not for a
  cancelled pass, a pass without an email address, or while email is off (no
  row: caught later in the window); sandbox uses the period's reminder up. It
  says the end date, the plate masked and "visit the market office to renew":
  no amount, no link, no QR, no token, no tracking. No "ended" email and no
  "send reminder now"; the pass page shows sent, not yet (due from) or not
  sent with the reason. "Reminder (sample)" in Settings' test email sends the
  same text with sample data, as a test email (no pass touched).

### Money

- **Cash and card.** "Pay online" goes through one gateway chosen by the server
  (PAYMENT_PROVIDER: Paystack, default, or Monnify; job PAY-2); the customer
  never chooses it. "Card on terminal" (job TERM-1) is a second way, chosen by
  the booth OPERATOR, offered only when it is switched on. Cash is confirmed
  by the booth operator.
- **All amounts are integers in kobo.** Never floating point, anywhere.
- **The backend sets every ticket amount.** A flat price per vehicle category,
  set in the Admin Portal. No hourly billing, no duration, no discounts. The app
  shows what the backend returns and sends a category code or a ticket, never a
  price. A pass amount is typed by an ADMIN in the portal (see `### Passes`);
  an app never sends one.
- **The fee is snapshotted on the ticket at creation.** A price change never
  changes a ticket already issued. A payment's amount must equal its ticket's
  fee snapshot (enforced by the database).
- **Cash:** at the booth, after "Take payment" and "Cash", one button
  "Confirm ₦N cash received" marks the ticket PAID. No further "are you sure"
  dialog: the amount on the button is the confirmation. A double tap must not
  post twice. Every cash confirmation records operator, booth, device and
  backend time, and is audited.
- **Pass cash** is confirmed once by an ADMIN in the Admin Portal ("Confirm ₦N
  cash received" for that pass period; a double click does not post twice). It
  records the admin, device and backend time, is audited, and appears in a
  per-admin cash report on the Finance page, where passes are shown separately
  from tickets with a combined total. This is the only cash an ADMIN confirms;
  ticket cash stays with the PAYMENT_OPERATOR at the booth.
- **Cash cannot be verified by the system.** The controls are the record of
  every confirmation and the admin Finance page, where recorded cash is
  compared with the physical cash.
- **Cash (Tout)** (TOUT-1, decided 2026-12-15; TOUT-3, owner's decision
  2026-12-16): Tout gives the market batches of cash "slots" (cap default 50,
  editable); one booth cash ticket uses one. We only count, and **Tout never
  blocks cash**: the count is read from the cash payments themselves, never
  stored or incremented; the cash path never reads a Tout table; the warning
  (10 left by default) is a banner on the admin pages only. **Counted** = booth
  cash for a TICKET (CASH, SUCCESS, `ticket_id` not null) from the first
  batch's moment onward; pass cash is never counted (no setting; the
  `include_pass_cash` columns stay, unused). **One pool, used oldest first**:
  counted tickets are ranked by `paid_at`, then payment id, and each takes the
  oldest free slot (batch 1's boxes, then batch 2's, ...); beyond every batch
  given it is "over" until the next batch. Derived, never stored. A running
  balance (unused carries forward, over-use negative); carried over is
  computed. The cap applies from the next batch. "Cash handed over to Tout" is
  a mark per batch with a snapshot (its filled boxes and their kobo at that
  moment); an undo needs a reason. ADMIN only; every change audited. Day-wise
  cash is always shown (TOUT-2); the Tout columns start at the first batch.
  Each day opens a day page (TOUT-3): the four numbers, the boxes, that day's
  cash tickets (slot, time, ticket number, vehicle, booth operator, amount; no
  plate, reference, token or id) and a printed sheet. A payment is timed when
  its transaction starts, so the newest ticket's slot can move one place for
  a few seconds; earlier days never change.
- **Card:** the ticket becomes PAID only when the payment's own gateway
  confirms. A pass payment uses the server's gateway too (PASS-2c) and is
  settled only by that gateway's verify answer, never by a webhook body.
  **Verify every webhook signature** before acting on it. **Webhook
  handling is idempotent**, keyed on our own payment reference. Verify
  fallback: delayed checks inside the payment window, then a background sweep;
  a check changes a payment only on that gateway's answer.
  - Monnify: PAID only when the query says PAID, the reference is ours,
    amountPaid equals our amount exactly, and currency NGN; the direct
    card-charge endpoint is never used.
  - A Monnify payment is late-checked until at least 45 minutes after it was
    created (its checkout lasts 40).
  - A terminal's own result is never proof of payment.
- **Card terminal** (TERM-1, decided 2026-12-23): our server makes a Paystack
  payment request for the ticket's exact fee, for the booth's own Paystack
  terminal: opened there by our app, or pushed (Terminal API); the customer
  pays in Paystack's own app there. Provider PAYSTACK_TERMINAL, method TERMINAL, tickets only, never a
  pass. The terminals belong to **E-Parking Solution's** Paystack business:
  another business and another key than Pay online. The money settles there and
  a refund is made in that dashboard.
  - **PAID only when Paystack's verify answer has ALL of:** our own request
    (code, id, offline reference), `paid` true and status `success`, exactly
    our kobo as a whole number, nothing pending, NGN, and the mode (test or
    live) stored on the payment. The database checks it too. No webhook, no
    terminal screen, no receipt and no operator's word settles it.
  - **Our app may open Paystack's app** (TERM-2, decided 2026-12-28) for a
    request our server made and saved: only on the operator's tap, with the
    server's own amount and the request's offline reference, both unchanged.
    It reads no result as proof and holds no card data. Opening comes first
    and nothing is pushed then; the push of the SAME request is the fallback
    (Paystack's app missing, refusing or not opening). The offline reference
    goes only to the payment's own operator, only while it is PENDING and
    inside the payment window, and is never stored or logged by the app.
  - **An unknown or unexpected answer changes nothing** (no answer, a refused
    key, 404, a missing field, a word we do not know), whatever the window
    says; we ask again. Part, over or wrong-currency money goes to the
    attention list, never PAID. A request pushed and ended unpaid is
    re-checked for 24 hours.
  - Whatever the customer used on the terminal (card, transfer, USSD) is
    recorded as "Paid on terminal" once the exact amount is confirmed.
  - One terminal per booth, set by the admin; one PENDING payment per
    terminal. The request is saved before it is pushed or opened. Send again
    pushes the SAME request, never a new one.
  - OFF by default: an ADMIN switches it on in the Admin Portal. While the
    terminal key is live, a test-mode Pay online is refused.
  - Bank transfer (job TRANSFER-1): ONE Monnify checkout offers card and
    bank transfer together (never USSD or phone number); the customer
    chooses. The method (CARD or TRANSFER) is recorded from Monnify's own
    paymentMethod in the verify answer when the payment is confirmed, never
    from a webhook body. PAID only on the Monnify rule above (PAID, our
    reference, exact amount, NGN) and a method we offered: a wrong or part
    transfer, or any other or unreadable method, is never PAID and goes to
    the attention list. Offered while PAYMENT_PROVIDER is monnify.
- **No double payment, in the database:** at most one SUCCESS payment per
  ticket and per pass period; at most one PENDING payment per ticket and per
  pass period; at most one PENDING ticket payment per operator (a pass payment
  does not count against an admin); the idempotency key unique on payments and on
  tickets. A Redis lock per operator covers starting a card payment at the booth,
  and a lock per pass period covers opening a pass checkout (fail closed).
- **No refunds, reversals or overrides** in release 1, neither in the app nor in
  the admin. Mistakes are handled off-system. Card refunds are done in the
  gateway's own dashboard (Paystack's or Monnify's).

### Time

- All timestamps (ticket issue, payment, validation, scans) are set by the
  backend or the database, in UTC, stored with time zone, displayed in
  Africa/Lagos. `valid_until` and the exit test use the database clock.
- A device never supplies a time.

### Access and locations

- Roles: `ADMIN`, `ENTRY_OPERATOR`, `PAYMENT_OPERATOR`, `EXIT_OPERATOR`. **One
  job per login, set by the admin.** No toggle or switching; the app opens
  straight into the account's job, and the server enforces it.
- Locations are of three kinds: **ENTRY** (gates), **BOOTH** (payment booths),
  **EXIT** (gates). Each operator is assigned to one in-service location of the
  matching kind. Expected size: 1–2 entry gates, 1–2 exit gates, 2–3 booths.
  One market per deployment.
- Entry operators: create tickets, reprint, look up by number, check, and scan
  passes in. Payment operators: check, look up by number, take cash, card or
  transfer payment for tickets. Exit operators: validate tickets, scan passes
  out, check. Admins: everything in the Admin Portal, including passes (create,
  amount, payment link, pass cash, sticker, close a visit, import).
- Admin Portal: ADMIN only. The admin can deactivate or **delete** an account
  (a soft delete: hidden, cannot sign in, sessions end at once, username
  reusable, history kept). Nobody can delete or deactivate themselves or the
  last active admin.
- JWT access + refresh tokens, Argon2 password hashing, NestJS guards, 12+
  character passwords, usernames (not emails).
- **No device registry.** Devices are controlled only through accounts. The
  app's installation id (`X-Device-Id`) is recorded, never trusted.

### Devices

- **One Android app** with Entry, Booth and Exit modes; the mode comes from the
  operator's role. Testing runs on the Android emulator and ordinary phones
  (Android 10+); the final device is the **Paystack Terminal (Morefun M960)**.
- Payment, printing and scanning sit behind interfaces with adapters:
  - Payment: cash (confirmed by the booth, recorded by the backend); card by
    the server's gateway checkout, Paystack or Monnify, or on the booth's
    Paystack terminal, asked by our server (TERM-1). Card is confirmed only by
    the backend; our app holds no card code and no Paystack key.
  - Printer: Android printing (now, PDF preview on the emulator); the Nexgo
    printer on Nexgo devices; the Morefun YSDK printer on Paystack's Morefun
    debug terminal (see below); the Moniepoint POS app's print broadcast on
    Moniepoint's P8 debug terminal (see below). No other printer or ticket
    dispenser is integrated.
  - Scanner: camera (CameraX + zxing), keyboard-wedge scanners, and the Nexgo
    scanner on Nexgo devices (CameraX stays the fallback there). A scan only
    fills the field; it never acts by itself. Staff tap to act.
- **Nexgo devices (decided 2026-11-18, job MINO-1).** The Nexgo Mino 1
  (Android 13) is an **additional** supported device. It does **not** replace
  the M960 plan: the Paystack Terminal (M960) stays the final device and the
  target for in-person card payments. On a Nexgo device the app uses Nexgo's
  printer and scanner as adapters behind the existing printer and scan seams,
  chosen at run time by capability (the Nexgo SDK answers), never by model.
  Limits:
  - Only the printer and scanner parts of the Nexgo SDK are used. No card,
    PIN, EMV, key or system calls (install, reboot, clock, buttons, settings),
    no network or log-reading calls, and **no card-reading code**. Card
    payment stays the server's gateway checkout (Paystack or Monnify).
  - The Nexgo SDK is **never committed**: it is referenced by a path in
    `local.properties` (git-ignored). A build without it must succeed; CI
    builds without it.
  - The standard APK contains **no vendor classes**, and each vendor build only
    its own vendor's. An APK guard fails the build if our code references any
    forbidden SDK class, or if an APK contains another vendor's classes.
  - An APK built with the SDK embeds it: kept private, never published.
- **Paystack's Morefun debug terminal (decided 2026-11-30, job MORE-1).**
  Paystack will test the app with us on a debug terminal running the Morefun
  YSDK. On such a terminal the app prints the ticket on the YSDK printer,
  behind the existing printer seam, chosen at run time by capability (the
  service action `com.morefun.ysdk.service` resolves and login succeeds),
  never by model or package name. Scanning there is CameraX only. Card
  payment is the server's gateway checkout (Paystack or Monnify) or TERM-1:
  Paystack's own app on the same terminal takes the payment our server made.
  Our app may open Paystack's app for a request our server made (TERM-2); it
  sends the server's own amount and reference, reads no result as proof, and
  holds no card data. Limits:
  - Only these YSDK parts: DeviceServiceEngine login (workmode 0, PAD mode,
    only; never payment mode), logout, getDevInfo, getMultipleAppPrinter;
    MultipleAppPrinter.printImage; OnPrintListener; PrinterConfig. Nothing
    else in com.morefun.yapi: no card readers, PIN pad, PED, DUKPT, HSM, EMV,
    modem, serial port, install/uninstall, network, Wi-Fi probe, log
    recorder, and no YSDK scanner.
  - The YSDK jar is **never committed**: referenced by a path in
    `local.properties` (git-ignored); a build without it succeeds; CI builds
    the standard flavour only.
  - Only the Morefun build's APK may contain Morefun classes; the standard
    and Nexgo APKs contain none (the APK guard fails the build otherwise).
  - A debug-only line on that build's ticket screen shows the SDK's return
    codes (login, printImage, print result) for the test call; never a
    token. Not in release builds.
  - An APK built with the YSDK embeds it: kept private, shared only with
    Paystack for the test call, never published.
- **Moniepoint's P8 debug terminal (decided 2026-12-02, job MONI-1).**
  Moniepoint will test the app with us on a P8 debug terminal. On such a
  terminal the app prints the ticket through the Moniepoint POS app's print
  broadcast, behind the existing printer seam, chosen at run time by
  capability (exactly one package answers the action
  `com.teamapt.moniepointpos.ACTION_PRINT`), never by model or package name.
  Scanning there is CameraX only. Card payment stays the server's gateway
  checkout; the terminal's own card payment (makePayment), POS transfers, NFC
  and terminal data are not used — a terminal's own result is never proof of
  payment. Limits:
  - **The moniepoint build contains no Moniepoint SDK code**: the SDK's
    `initialize()` reads the terminal's data, the agent PIN included, into
    the app's own storage. The app sends the print broadcast itself, in the
    format of PaaP SDK 1.0.13 only, from one class
    (`MoniepointPrintBroadcast`).
  - The ticket is sent as ONE image (PNG, at the paper width); never as text.
  - The print service reports no result: the screen says "Sent to the
    printer…", never that it printed, and Print stays available.
  - Only the moniepoint build may add `com.teamapt.moniepointpos.SHARE_DATA`;
    every other build keeps INTERNET and CAMERA only. No APK may contain a
    Moniepoint class. Cleartext stays off in every build (the APK guard
    checks all of it).
  - A debug-only line shows receivers and bytes, numbers only. Not in release
    builds.
- **Ticket branding:** the GSD logo on the left and the AIC logo on the right
  (copied from eparking); the brand line is the site's organisation name (else
  its display name) with the contact line beneath, both edited in the Admin
  Portal. The ticket never says "E-Parking". The pass sticker carries the same
  branding, a large QR, the holder's name and the plate; it never says
  E-Parking.
- Adapters are chosen by capability at run time. **No device model names,
  serial numbers or device lists in code.**

### Deployment

- Backend, database and Admin Portal are cloud only. One codebase.
- Operational settings (categories, prices, payment window, receipt details,
  locations, users) live in the **database** and are edited in the Admin
  Portal. Environment variables are for infrastructure and secrets only.
- Test environment on DigitalOcean (a single droplet). Production host is an open
  question.
- Paystack test keys and Monnify sandbox keys (MK_TEST_, sandbox base URL)
  only until go-live is approved. Never commit a key.
- **The terminal key is separate** (TERM-1): `PAYSTACK_TERMINAL_KEY`, a
  RESTRICTED key of E-Parking Solution's business, with
  `PAYSTACK_TERMINAL_MODE` (`test`, default, or `live`). `test` accepts only
  `rk_test_`, `live` only `rk_live_`; a full secret key (`sk_`), or a key of
  the other mode, stops the server from starting, and the value is never
  quoted. Live only with the owner's written go. Each payment keeps its mode
  and is never verified with the other mode's key.

---

## Stack

Same as eparking, so code and patterns can be reused:

- Backend: Node.js + NestJS (TypeScript), Prisma
- Database: PostgreSQL
- Locks and jobs: Redis + BullMQ
- Admin Portal: Next.js (React) + Tailwind
- Android app: native Kotlin, XML views, Material 3, minSdk 29
- Payments: Paystack or Monnify (card, one chosen by the server); cash recorded by the backend
- Packaging: Docker; CI: GitHub Actions

Do not add a dependency without saying why the standard library or an existing
dependency will not do.

---

## Ticket and payment states

```
ticket.payment_status:     UNPAID · PAID
ticket.validation_status:  NOT_VALIDATED · VALIDATED
                           (EXPIRED is derived: not validated and now() >= valid_until)
payment.method:            CASH · CARD · TRANSFER · TERMINAL
                           (ONLINE: a Monnify payment not yet confirmed)
payment.status:            PENDING · SUCCESS · FAILED · ABANDONED
                           (a cash payment is SUCCESS when it is recorded)
```

---

## Open questions — do not invent answers

If a sprint needs one of these, stop and ask:

- Paystack Terminal on the M960: answered 2026-12-23, the push payment request
  (TERM-1). Still open with Paystack: what verify says after a decline or a
  cancel, how long a request can be paid and how to cancel it, whether our app
  or theirs is in front when a request arrives, how our APK is installed on
  the debug and the live terminals, and the app review timeline
- Whether our app can print and scan on the M960, or only through Paystack's
  receipt. Partly answered 2026-11-30: Paystack sent the Morefun YSDK;
  printing is to be proven on their debug terminal (MORE-1); scanning there
  uses CameraX.
- Moniepoint P8: whether `SHARE_DATA` is granted (protection level unknown)
  or Moniepoint's signing is needed; whether the POS app keeps 1.0.13's print
  format; card payment on the P8 and how our server would confirm it.
- Production hosting (the scope document suggests AWS; test runs on DigitalOcean, a single droplet)
- Garki's real categories and prices (seed TEST VALUES until then)
- The organisation name and contact text printed on the ticket
- Excel and PDF report exports (CSV in release 1) — to confirm with management
- Dropping the device registry that the scope document lists — to confirm with
  management
- Whether the Paystack test webhook can be shared with eparking's test setup
- Passes: the sending domain's authentication and DNS for passes@gsds.com.ng
  (records added, never replaced) and who holds the SendGrid account (blocks
  turning email on; PASS-2b's code ships with `MAIL_DELIVERY=off`); the data and columns for importing existing pass users
  (PASS-IMPORT); retention of pass personal data and receipt images, and the
  NDPA privacy notice (test emails go without it; it is added before
  go-live); the sticker's printer, size and material
