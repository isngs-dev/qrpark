# MORE-1 — checks on Paystack's Morefun debug terminal

Steps for the test call with Paystack, run on their debug terminal (Morefun
YSDK). Install the **morefun** debug build pointed at the hosted test
environment (`android/BUILDING.md`, "Paystack's Morefun debug terminal").
Use TEST tickets only. The APK embeds the YSDK: share it with Paystack for
this call only.

After every print, the debug build shows one line under the message:
`login <code> · printImage <code> · result <code>`. Write each line down; it
holds numbers only.

## D. Finding the printer: by capability, never by model

- **D1. Install.** Install the APK on the terminal. If installing is
  refused, write down the exact message. A signature or verification error
  means the terminal accepts only Paystack-signed apps.
- **D2. Print.** Sign in as an entry operator, create a ticket and tap Print.
  It must print on the **terminal's printer**, with no Android print dialog.
- **D3. Fallback.** If the Android print dialog opens instead, the app did not
  find or log in to the YSDK service. Record the debug line:
  - `login -` means the service never answered: it did not resolve, or the
    bind failed (see T21);
  - `login 1` means the login was refused.

  Either way, the app has fallen back to the standard behaviour, as designed.

## P. Printing (entry operator)

- **P1. The ticket.** The print matches the ticket screen:
  - GSD logo left, AIC logo right, and the header lines;
  - one QR;
  - vehicle type, fee in naira, issue time, "Valid today only", ticket
    number, entry gate, and the footer.

  The debug line reads `login 0 · printImage 0 · result 0`, or `login 2 · …`.
- **P2. Width.** The ticket is drawn at **384 dots** (58 mm), because the YSDK
  reports no paper width. If the paper is wider, the ticket sits on the
  left; if narrower, it is cut off on the right. Note which (T19).
- **P3. QR.** Scan the printed QR on Check with Scan with camera (CameraX).
  It must show the same ticket number.
- **P4. Reprint.** Tickets list, the same ticket, Reprint, then Print.
  - The QR scans to the same ticket.
  - In the Admin Portal: still one ticket, no payment from the reprint, and
    the reprint is in the audit log.
- **P5. Out of paper.** Open the paper cover, or run the roll out, and tap
  Print. The screen must say "Printing failed. Tap Print to try again.",
  never "Sent". Record the debug line; we expect `-1005`.
- **P6. Double tap.** Tap Print twice quickly: exactly one ticket comes out.
- **P7. Session.** Leave the ticket screen (Done), make a new ticket, and
  print again. It still prints, because login happens again when needed.
- **P8. Booth and exit.** They have no Print button anywhere.

## S. Scanning

- **S1. CameraX.** On the booth, the exit and the entry Check, tap Scan with
  camera. The **CameraX** screen opens; the YSDK scanner is never used.
  - Scan a printed ticket. The field fills, and nothing happens until the tap.
  - Note how well the terminal's camera reads the QR (T20).

## L. The token never reaches the log

Run step **L1** of `docs/nexgo-n86/mino1-test-plan.md` on this terminal,
with the same rules: a TEST ticket, the token only in a shell variable, and
counts and process names only in the record.

- **Our code** never logs a token (source tests and the APK guard).
- **The printer** receives the ticket as an image only (`printImage`; the
  guard refuses `printStr`).
- **Expected:** all counts 0.

## What is NOT used on this terminal

The run must show none of these:
- payment mode (workmode 1);
- card reading, PIN pad, EMV, keys;
- the YSDK scanner;
- install or uninstall, network, and the log recorder.

The APK guard checks it on every build. On the call, it is simply never
touched.
