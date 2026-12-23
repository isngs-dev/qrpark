# 02 — Scope

Source: "Scope of Work – QR-Based Market Parking Payment & Validation System"
(management), narrowed by the decisions of 2026-11-07 (`CLAUDE.md`) for a fast
festive-season launch. Anything not in the MVP list waits for Phase 2.

## MVP (festive launch)

**Android app (one app; Entry, Booth and Exit modes)**
- Operator login; the mode and location come from the account. No switching.
- Entry: pick the vehicle category (no customer data), ticket created at once
  (UNPAID), print the QR ticket (Android print), recent list, lookup by number,
  reprint, check.
- Booth: scan (camera or built-in scanner) or look up by number, check, then
  take payment: **cash** (one confirmation button) or **card** (the server's
  gateway checkout, Paystack or Monnify; PAID only when that gateway
  confirms).
- Exit: scan, validate once (PAID only), big clear result including "Payment
  required"; check.
- Works on Android 10+ (tested on the emulator); built so the Paystack Terminal
  (M960) can be added as the final device.
- **Nexgo Mino 1** (Android 13), an additional supported device (job MINO-1,
  2026-11-18), not a replacement for the M960: on a Nexgo device the ticket
  prints on the Nexgo printer and tickets can be scanned with the Nexgo
  scanner (CameraX stays the fallback), chosen at run time by capability.
  Only the SDK's printer and scanner parts; no card reading (card payment
  stays the server's gateway checkout (Paystack or Monnify)); the SDK is
  never committed; the standard APK holds no vendor classes (CLAUDE.md,
  Devices).
- **Paystack's Morefun debug terminal** (job MORE-1, 2026-11-30): for
  Paystack's test call, the ticket prints on the terminal's YSDK printer
  (PAD mode only); scanning is CameraX; card payment stays the server's
  gateway checkout (Paystack or Monnify). Chosen at run time by capability;
  the YSDK is never committed; only the Morefun build contains Morefun
  classes (CLAUDE.md, Devices).
- Printing on Moniepoint's P8 debug terminal through the Moniepoint POS app's
  print broadcast (no Moniepoint SDK in the app); scanning there by camera.

**Backend**
- Auth and roles (ADMIN, ENTRY_OPERATOR, PAYMENT_OPERATOR, EXIT_OPERATOR);
  locations (entry gates, booths, exit gates); categories and prices;
  settings; accounts including soft delete.
- Tickets: created at entry with a fee snapshot and same-day validity; lookup
  by trailing characters; reprint.
- Payments: cash confirmation at the booth; card with Paystack (initialize,
  signed webhook, verify fallback with delayed checks, background re-check,
  idempotency, per-operator lock); Monnify (sandbox) as a second gateway
  behind PAYMENT_PROVIDER; database guards against double payment.
- Atomic single-use exit validation requiring PAID; read-only check; scan log;
  audit log.

**Admin Portal**
- Login; vehicle types & prices; settings (site name, organisation name and
  contact line, payment window); locations; operators (create, assign,
  deactivate, delete, reset password); transactions list/search/detail;
  incomplete sessions; finance / revenue (cash vs card); dashboard; CSV export.
- Cash (Tout) (TOUT-1): counting booth cash payments against Tout's batches of
  cash slots, the running balance, the daily record and monthly cash, and the
  "cash handed over to Tout" mark per batch. It only counts; it never blocks
  a cash payment. No integration with Tout.

**Deployment**
- Test environment on one DigitalOcean droplet (Docker Compose, Caddy), seed
  scripts, test data (TEST VALUE prices).

## Phase 2 (after launch)

- Terminal scanning on the Paystack Terminal (M960) — after Paystack answers
  (terminal printing is MORE-1). Card payment on it is no longer Phase 2: job
  TERM-1 (2026-12-23) builds it, behind a switch that is off by default.
- Terminal card payment (Moniepoint PaaP, Way B) behind the terminal seam.
- Excel and PDF report exports — TO CONFIRM with management (CSV in release 1).
- Finer role permissions.
- Production hosting move if required (the scope document suggests AWS).

## Out of scope (scope document §7, and our decisions)

- ANPR, plate numbers, vehicle registration; any customer data (name, phone)
- Parking duration, time tracking, hourly or time-based fees
- Ticket dispenser integration (operators hand tickets over); other printers
  (beyond Android printing, the Nexgo printer on Nexgo devices, the Morefun
  YSDK printer on Paystack's Morefun debug terminal and the Moniepoint POS
  app's print broadcast (P8))
- Card reading on Nexgo devices (card payment stays the server's gateway
  checkout (Paystack or Monnify); in-person card payment is the Paystack
  terminal's, TERM-1)
- Card reading, payment mode (workmode 1) and the YSDK scanner on the Morefun
  terminal (card payment there is the server's gateway checkout, or a request
  our server pushes to Paystack's own app, TERM-1)
- Card payment (makePayment), POS transfers, NFC and terminal data on the
  Moniepoint P8 (card payment stays the server's gateway checkout)
- Barrier integration
- Occupancy / slot management (parking spaces; Tout's cash "slots" are a
  count of cash payments, TOUT-1, not this)
- Customer mobile app, customer accounts, SMS/email
- Refunds, payment reversals, status corrections and supervisor overrides, in
  the app and in the admin (card refunds in the gateway's own dashboard only)
- Offline validation and offline payment synchronisation
- Device registry (decided 2026-11-07: devices are controlled through accounts
  only; the scope document lists one — TO CONFIRM with management)
- A switch to enable or disable payment methods (the scope document §4.4A
  lists one; not in the decisions — TO CONFIRM with management)
- More than one market per deployment
- Advanced analytics / BI
