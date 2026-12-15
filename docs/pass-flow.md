# QR Parking: User Flow (Normal and Pass)

Written in the review room, 2026-12-03, updated 2026-12-09. Copied into the
repository with PASS-1 (2026-12-09) and aligned with the review of the PASS-1
plan; the locked rules are in CLAUDE.md, `### Passes`, which wins where the
two differ. Changes from the review room's copy:
- One pass per plate: any pass not cancelled holds its plate, expired
  included (was: an unpaid pass does not hold it). An unpaid pass can be
  cancelled, which frees the plate.
- A new checkout is made only after Monnify confirms the earlier one is unpaid
  and past its late-check window (was: each open creates a fresh checkout).
- Exit never traps a car: an expired pass, one with no open visit, or a second
  exit scan is let out and flagged (DUPLICATE_EXIT for a second exit).
- Pass payments always use Monnify; receipts JPEG or PNG, 5 MB at most.
- "Still to be decided": the decided items moved into the text.

## The app in one page

Two kinds of customer at Garki International Market: **normal users** (a paper
ticket for one visit) and **pass users** (a pass for a month or longer, with a
QR sticker on the car).

One rule covers both: nothing counts as PAID until the payment gateway confirms
it, or cash is confirmed (a payment operator at a booth for tickets; an admin in
the portal for passes). A normal ticket is created UNPAID at entry and is only
marked PAID after that confirmation. A PASS is different: no pass QR exists, and
nothing printable, until its payment is confirmed.

| | Normal user | Pass user |
| --- | --- | --- |
| Holds | Paper ticket, one visit | QR sticker on the car, for the pass period |
| Created | At the entry gate, by the operator | In the Admin Portal, by an admin |
| Pays | At the payment booth, cash or card | In the Admin Portal: card link, bank transfer, or cash |
| At the market | Entry, booth, exit | Scan at entry and scan at exit |

## Normal user: one visit, one ticket (unchanged)

1. Entry: operator picks the vehicle type, taps New ticket. Ticket created
   UNPAID with an opaque token, ticket number, fee snapshot. Prints.
2. Payment booth: operator scans, takes cash (one confirm tap) or card (gateway
   checkout). PAID only on gateway confirmation or the cash confirmation.
3. Exit: operator scans and taps Validate. One conditional update. Once, on the
   day issued.

## Pass user: everything happens in the Admin Portal

### Set up once, by the admin

- Customer categories: shop owner, taxi driver, regular user. Configurable.
- Durations per category, configurable: shop owner fixed at one year, taxi
  driver fixed at one month, regular user chooses 1, 3, 6 or 12 months.
  Calendar months.
- Vehicle types: the same list the gates use.

### Creating a pass

1. Admin opens New pass: name, phone, email (required: the payment link goes
   there), vehicle plate number, vehicle type, customer category, duration (the
   choices depend on the category).
2. Shop owners only: the admin must first upload an image of the shop owner's
   receipt (rent or registration receipt), JPEG or PNG, 5 MB at most. Stored
   privately as proof (in the backup); only admins can open it, as a download,
   and every view is logged. Without it the pass cannot be created.
3. The admin types the AMOUNT. There is no price list. A positive whole number
   of kobo, at or above the minimum-amount setting when it is on (off by
   default). Logged with the admin's name. The amount and duration are frozen
   while a payment link for the period is live (an expired one too, until it
   is revoked), or once any payment exists for it (cash included). To fix a
   wrong amount: revoke the link, change the amount, send a new link; a
   renewal is fixed the same way, without cancelling the pass.
4. The pass is saved UNPAID. It has no QR yet and cannot be used.

### Payment

Four ways, chosen by the admin in the portal:

1. Card link (PASS-2): the customer gets an email with OUR payment link, valid
   24 hours, for one period (each renewal gets its own link). Opening it shows
   the first name, the surname's initial, the plate masked and the amount;
   only its Pay button opens ONE checkout (card and bank transfer) with the
   server's gateway, the same as the booth's (PASS-2c: Paystack now, or
   Monnify). A new checkout is made only after the gateway confirms the
   earlier one is unpaid and 45 minutes have passed, or after an admin
   stopped it. If the 24
   hours pass unpaid, or the email did not go, the admin presses "Send a new
   link"; the old link stops working (no double charge). "Revoke link" stops
   it without a new one. The pass page shows the link, its email (accepted,
   refused, or "not sent" when there was no answer within 2 minutes) and how
   often it was opened (a hint only: mail scanners open links too).
2. Pay at the desk (PASS-2c): "Pay by card or bank transfer now" on the pass
   page, for a holder standing at the desk, no email needed. It makes the
   period's pay link (never emailed; it replaces a live emailed one) and its
   checkout, and shows them at once: a QR of the pay link the holder scans
   with their phone, and a button that opens the checkout on the desk's
   device. The page checks by itself and shows PAID only when the gateway
   confirms it. The QR exists once: after a reload the page says it cannot
   be shown again; "Stop this checkout" (it asks first, and warns that money
   arriving later is refunded in the gateway's dashboard), then Pay now
   again. Not offered, with the reason, when the gateway has no keys or the
   amount is under its minimum (Paystack ₦50).
3. Bank transfer: through the gateway, the same link or desk checkout, the
   same exact-amount rule. A wrong or part payment is never PAID.
4. Cash: the admin takes the cash and confirms once in the portal that it was
   received. Not while an online payment is in progress: stop it first. (NEW: changes the locked rule that only a PAYMENT_OPERATOR confirms
   cash. Audited; per-admin cash report.)

The pass becomes ACTIVE only when payment is confirmed. The customer gets a
payment receipt by email. The QR is NEVER emailed.

### The sticker

1. Once paid, the admin sees the pass in a "Paid, sticker not printed" list.
2. Admin prints the sticker from the portal: large QR, market branding, and
   below it the name and vehicle number.
3. The sticker goes on the customer's car. No plastic card.
4. Damaged sticker: reprinted with the SAME QR (decided 2026-12-03). A new-QR
   option may be added later, so keep a QR (token) history in the data model and
   do not expose a replace button yet.
5. As built (PASS-1): the QR is drawn in the portal page by a bundled library
   (qrcode-generator, no outside QR service). The address carries only the pass
   id; the token reaches the page through a POST answered with no-store, lives
   only in that page's memory, and is dropped once the print dialog closes or
   the page is closed. The sticker shows no valid-until date: a renewal keeps
   the same QR, so a printed date would go out of date.

### Renewing

1. The system emails every pass user 7 days before the pass ends. Email first;
   WhatsApp later. (PASS-4, 2026-12-15.) Once per period: from 7 days before
   the last valid day up to that day (Lagos dates, the database's clock), in
   hourly runs 09:00-18:00 Lagos; if the server was down on the day, the next
   run in the window sends it, never after the pass has ended. A renewal
   already paid moves it to the new end date. No amount, no link, no QR: "visit
   the market office to renew", the plate masked. Never two: a send with no
   answer from SendGrid is not tried again (the holder may get none; the pass
   page says so, and the office can phone). No "ended" email. An imported pass
   with less than 7 days left gets one on the first run. While email is off
   nothing is recorded, so turning it on catches the passes still in the window.
2. The admin finds the pass, enters the amount for the new period, takes
   payment the same three ways.
3. The QR stays the SAME. Nothing is reprinted.
4. Early renewal: the new period starts the day after the old one ends (valid
   until the 13th, renewed on the 12th: runs from the 14th). Two renewals paid
   in advance follow on: each starts the day after the latest end date.
5. Late renewal (paid after the end date): the new period starts the day
   payment is confirmed.
6. Calendar months: a period of N months ends the day before the same date N
   months later; if that date does not exist, the last day of that month
   (31 Jan + 1 month: 28 Feb, or 29 Feb in a leap year; 30 Jan: 28 Feb; 14 Jan:
   13 Feb). Lagos dates, set by the database when payment is confirmed.

One pass per plate: any pass not cancelled holds its plate, expired included
(an expired pass is renewed, never created again). An unpaid pass that will
not be paid is cancelled by an admin with a reason (only while it has no
successful or pending payment); the plate is then free. A payment that arrives
later for a cancelled pass is recorded and goes to the attention list; it never
makes the pass PAID.

## Pass user at the market

Same gates and same app as everyone else. No ticket, no booth, no fee.

1. Entry: operator scans the sticker. Screen shows: pass user, name, customer
   category, vehicle number, vehicle type, valid-until date. The operator
   compares the plate with the car. The visit is recorded as INSIDE.
2. Exit: operator scans the same sticker. The visit closes, green screen.

Refused at entry: expired; not active (never paid); already inside (the same
QR cannot be inside twice); not found / not our QR; cannot verify (no
connection, nothing approved offline). The operator's plate check is the second
guard.

Exit never traps a car: an expired pass, or one with no open visit, is let out
and the visit is flagged for the admin; a second exit scan of the same pass is
let out too and flagged DUPLICATE_EXIT. A visit never closed (missed exit scan)
is closed by an admin with a logged reason.

As built (PASS-3, 2026-12-09):
- The gates use their own endpoints, called only by the PASS-3 app. An older
  app that scans a sticker gets a result it does not know and shows "Cannot
  verify"; nothing is opened or closed for it.
- A second exit counts as a duplicate only within 2 minutes of the pass's
  last exit AT A GATE. An admin's "close this visit" does not start that
  window.
- Refused at entry (expired, already inside): the screen says "Send to the
  admin office, or issue a ticket". The "your last attempt went through" note
  shows only when the same operator entered this pass in the last 5 minutes.
- The Visits page lists cars inside now (oldest first; any that entered on an
  earlier day are highlighted and counted at the top), closed visits and
  flagged exits (last 7 days by default). Read-only, except Close this visit.

## Rules that never change

- A ticket is only ever marked PAID by gateway confirmation or a cash
  confirmation. A pass has no QR until its payment is confirmed.
- The QR holds a random code only: no name, plate, id or payment reference.
- The backend sets every amount in whole kobo. For passes the admin types the
  amount once; it is then frozen and logged.
- One scan, one decision. A pass QR can be inside only once at a time.
- Nothing is approved offline. Checking never changes anything.
- QR codes are never written to logs.
- Every pass creation, amount, renewal, reprint and admin change is logged with
  the admin's name.

## Decided since (2026-12-09)

- Minimum amount: a setting, off by default.
- Late renewal and calendar month ends: as written above.
- Existing pass users: imported as already active (a logged exception to "pay
  first", job PASS-IMPORT), each pays normally at renewal.
- A visit never closed: an admin "close this visit" button with a logged
  reason (PASS-3).
- Finance shows passes separately from tickets, with a combined total.
- (2026-12-14, PASS-2c) Pass payments follow the server's gateway (Paystack
  now), each payment checked only with its own; pay at the desk; stop a
  checkout; the admin's test email; cancelled passes hidden from the list by
  default (never deleted); the sticker shows "vehicle type · plate" on one
  line.
- (2026-12-15, PASS-4) The renewal reminder email, as in "Renewing" step 1:
  at most once per period, no "ended" email, no "send reminder now" button,
  sandbox uses the period's reminder up; Settings' test email can send it
  with sample data.

## Still to be decided

- Email: SendGrid from passes@gsds.com.ng (decided 2026-12-11); the domain's
  authentication and DNS and the account holder are still open: PASS-2b's
  code is ready (docs/07 §10c) and runs with email off until they are
  settled.
- The data available for importing existing pass users.
- Retention of pass personal data and receipt images; the NDPA privacy notice.
- WhatsApp reminders: business account and approved templates; email first.
- Sticker printer and weatherproof material.
