# 10 — Pass gates: device test (PASS-3)

What this checks: that a printed pass sticker on a real windscreen is read
reliably by the gate devices, and that the gate screens say the right thing
for every answer, on real phones and on the Nexgo and Morefun devices, before
the first sticker is handed to a customer.

The server: the test server (`https://qrpark-api.gsds.com.ng`, portal
`https://qrpark-admin.gsds.com.ng`), test site `garki-test`. Test data only.

How to use this page:

- Do the parts in order. Each step says what you do and **what you should
  see**. Tick the box, and write what you saw in the "Result" column when it
  differs.
- **Never photograph or paste a sticker's QR content, a password, an access
  token or `.env`.** A photo of a printed test sticker is fine; a photo of the
  gate screen is fine (it never shows a token).
- If something does not match **what you should see**, stop there and note
  the step, the device and what the screen said.

---

## Part 0 — What to have ready

- [ ] **APKs**: the PASS-3 build (b35 or later) on every device used:
  standard on the phones, nexgo on the Nexgo Mino 1, morefun on Paystack's
  debug terminal. **An older APK must not be on any gate or booth device**: it
  shows "Cannot verify" for a sticker (by design).
- [ ] **Accounts**: one ENTRY_OPERATOR (`entry-1`), one EXIT_OPERATOR
  (`exit-1`), one PAYMENT_OPERATOR (`booth-1`), each at an in-service location
  of its kind; an ADMIN in the portal.
- [ ] **Passes**, made in the portal by the admin (Passes → New pass, then
  Confirm cash, then Print sticker). Use made-up names and plates:

  | Pass | How to make it | Used for |
  |---|---|---|
  | P1 "valid" | paid today, 1 month | the normal run |
  | P2 "expired" | a period that ended before today (ask the developer to set one up on the test server, or use an imported pass whose period has ended) | expired at entry, flagged at exit |
  | P3 "valid, second car" | paid today | two cars in a row |

- [ ] **Stickers**: print P1, P2 and P3 on the sticker paper you mean to use,
  and **two extra P1 copies** (same QR): one at full size, one at the smallest
  size the printer will be set to. Also have one **parking ticket** printed
  from the entry app (for "not a pass").
- [ ] **A car** with a clean windscreen, and if possible a second car with a
  tinted or heated (wire-lined) windscreen.
- [ ] A tape measure, and a phone torch or a lamp (only to light the sticker
  for the test; the app itself never turns on a torch).

---

## Part 1 — The sticker on the windscreen

Stick the full-size P1 on the **inside** of the windscreen, lower corner on
the driver's side, QR facing out. Sign in on the entry device as `entry-1`,
tap **Scan pass**, then **Scan with camera** (or the device's own scanner
key). After each read, tap **Check** (read-only: nothing is recorded), then
**Next**.

| # | Condition | Distance from the glass | What you should see | ✓ | Result |
|---|---|---|---|---|---|
| 1.1 | Daylight, square on | 10 cm | read within 2 s; Check: green "Pass — valid today", "Outside", the plate | ☐ | |
| 1.2 | Daylight, square on | 20 cm | read within 2 s | ☐ | |
| 1.3 | Daylight, square on | 30 cm | read within 3 s (note if it does not) | ☐ | |
| 1.4 | Daylight, at an angle of about 30° | 20 cm | read within 3 s | ☐ | |
| 1.5 | Direct sun on the glass / glare | 20 cm | read; if not, note how far you had to move to read it | ☐ | |
| 1.6 | Shade or dusk | 20 cm | read; if not, note it | ☐ | |
| 1.7 | Night, only the gate's own light | 20 cm | read; if not, try with a lamp on the sticker and note both | ☐ | |
| 1.8 | Rain or wipers' film on the glass (spray water) | 20 cm | read; note how long it took | ☐ | |
| 1.9 | Tinted or wire-lined windscreen (second car) | 20 cm | read; note it | ☐ | |
| 1.10 | Smallest-size P1 copy | 20 cm | read; note the size that still reads at 20 cm | ☐ | |
| 1.11 | Each device: phone, Nexgo Mino 1 (Nexgo scanner and camera), Morefun (camera) | 20 cm | each reads | ☐ | |

Write down the **largest distance** that reads first time in daylight and at
night, for each device. That decides where the operator stands.

---

## Part 2 — The gate run (one car, through the whole flow)

Entry device signed in as `entry-1` (Scan pass screen); exit device as
`exit-1`; booth device as `booth-1`. Use P1 unless the step says otherwise.
For each step: scan, tap the button named, read the screen, tap **Next**.

| # | Where | What you do | What you should see | ✓ |
|---|---|---|---|---|
| 2.1 | Entry | scan P1, **Record entry** | green **"Pass — let in"**, the plate large ("Compare the plate: …"), name, customer category, vehicle type, valid until. Compare the plate with the car | ☐ |
| 2.2 | Entry | scan P1 again, **Record entry** | red **"Already inside — do not let in"**, "Inside since hh:mm at <gate>", "Send to the admin office, or issue a ticket." | ☐ |
| 2.3 | Portal | Pass visits → Inside now | P1 is listed, with the entry gate and time | ☐ |
| 2.4 | Booth | scan P1, **Check** | grey **"Pass holder — no payment here"**, the plate and name. **No Take payment button of any kind** | ☐ |
| 2.5 | Exit | scan P1, **Check** | green "Pass — valid today", "Inside since hh:mm at <gate>"; nothing changes | ☐ |
| 2.6 | Exit | scan P1, **Validate** | green **"Pass — allow exit"**, the plate large, name, category, vehicle, valid until | ☐ |
| 2.7 | Exit | scan P1 again, **Validate** (within 2 minutes) | green **"Exit already recorded at hh:mm"** with the amber line "At <gate> — let out." **Not red** | ☐ |
| 2.8 | Exit | scan P3 (never scanned in), **Validate** | green "Pass — allow exit" with the amber line "No entry scan on record — let out, reported to the admin." | ☐ |
| 2.9 | Entry | scan P2 (expired), **Record entry** | red **"Pass expired — do not let in"**, "Valid until <date>", "Send to the admin office, or issue a ticket." | ☐ |
| 2.10 | Exit | scan P2, **Validate** | green "Pass — allow exit" with the amber line "Pass expired <date> — let out, reported to the admin." | ☐ |
| 2.11 | Entry | scan the **parking ticket**, **Record entry** | grey "This is a parking ticket, not a pass", "Nothing to record here." | ☐ |
| 2.12 | Portal | Pass visits → Flagged | P1 (second exit scan), P3 (no entry scan), P2 (expired at exit) | ☐ |
| 2.13 | Portal | Pass visits → Inside now | P1 is no longer inside | ☐ |
| 2.14 | Exit | scan a **parking ticket** (paid), **Validate** | the ticket screens as before PASS-3 ("Valid — allow exit"); nothing about passes | ☐ |

---

## Part 3 — No connection (Wi-Fi and mobile data off)

Turn off Wi-Fi **and** mobile data on the device (airplane mode is simplest).

| # | Where | What you do | What you should see | ✓ |
|---|---|---|---|---|
| 3.1 | Entry | scan P1, **Record entry** | grey **"Cannot verify — no connection"**, "Do not let the vehicle in on this screen…". **Never green.** The scan stays in the field | ☐ |
| 3.2 | Exit | scan P1, **Validate** | grey **"Cannot verify — no connection"**, "Do not let the vehicle out on this screen…". **Never green** | ☐ |
| 3.3 | Booth | scan P1, **Check** | grey "Cannot verify"; no payment button | ☐ |
| 3.4 | Entry | turn the connection back on; tap **Record entry** again (the scan is still there) | the backend's real answer: green "Pass — let in" (or, if the first attempt reached the server after all, red "Already inside" with the line "If your last attempt showed Cannot verify, it went through") | ☐ |
| 3.5 | Exit | connection on; scan P1, **Validate** | green "Pass — allow exit" | ☐ |

The app never retries by itself and never records anything on the device.

---

## Part 4 — Old app (must be off every device before stickers go out)

Only if an older APK (b34 or earlier) is still at hand, on a spare phone:

| # | Where | What you do | What you should see | ✓ |
|---|---|---|---|---|
| 4.1 | Exit (old app) | scan P1, **Validate** | grey "Cannot verify"; nothing recorded (Pass visits unchanged) | ☐ |

Then uninstall it.

---

## Sign-off

| Item | Value |
|---|---|
| Date and time | |
| Devices and APK build number | |
| Largest first-time read distance (day / night), per device | |
| Sticker size and paper used | |
| Steps that did not match (numbers) | |
| Tested by | |

When every box is ticked, the stickers can be handed out.
