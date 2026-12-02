# MONI-1 — checks on Moniepoint's P8 debug terminal

Steps for the test call with Moniepoint, run on their P8 debug terminal.
Install the **moniepoint** debug build pointed at the hosted test environment
(`android/BUILDING.md`, "Moniepoint's P8 debug terminal"). Use TEST tickets
only. Card payment on the call is the server's Monnify checkout in the
WebView (PAY-2); the terminal's own card payment is not part of this job.

**This build contains no Moniepoint SDK code** (option B, decided
2026-12-02). The SDK's `initialize()` copies the terminal's data, the agent
PIN included, into the calling app's own storage, whatever its flags say.
So the app sends the terminal's print broadcast itself, in the **wire format
of PaaP SDK 1.0.13 only** (known issue T32):

- the action is `com.teamapt.moniepointpos.ACTION_PRINT`;
- `PRINT_DATA` is `[{"type":"IMAGE","value":"<Base64 PNG>","items":[]}]`;
- `RECEIPT_IDENTIFIER` is `Moniepoint PaaP sdk`.

**Ask Moniepoint on the call** whether their POS app on this terminal still
takes 1.0.13's format, and whether they accept an app that sends it without
their SDK.

After every print, the debug build shows one line under the message:
`receivers <n> · bytes <n>`. Write each line down; it holds numbers only:
- `receivers` is how many packages answered the print action;
- `bytes` is the payload's size.

## D. Finding the printer: by capability, never by model

- **D1. Install.** Install the APK on the terminal. If installing is refused,
  write down the exact message. A signature or verification error means the
  terminal accepts only Moniepoint-signed apps.
- **D2. Permission.** In Android Settings > Apps > QR Parking > Permissions
  (or `adb shell dumpsys package ng.gsds.qrpark`, if allowed), note whether
  `com.teamapt.moniepointpos.SHARE_DATA` is **granted** (T27).
  - If the POS app was installed after ours, Android may not have granted it:
    reinstall ours and look again.
- **D3. Print.** Sign in as an entry operator, create a ticket and tap Print.
  - Expected: no Android print dialog, and the screen says "Sent to the
    printer. The terminal gives no confirmation: if no ticket came out, tap
    Print again."
  - The debug line reads `receivers 1 · bytes <n>`.
- **D4. Fallback.** If the Android print dialog opens instead, no single
  package answered the print action. Record the debug line:
  - `receivers 0`: the POS app's receiver is not visible to us, or it is not
    there;
  - `receivers 2` or more: ambiguous, and the app never guesses.

  Either way, the app has fallen back to the standard behaviour, as designed.

## P. Printing (entry operator)

- **P1. Paper.** Look at the paper. The app cannot know whether it printed:
  the broadcast returns nothing (T28). Note one of:
  - printed;
  - nothing came out;
  - the POS app showed an error.

  If nothing came out, check D2 (SHARE_DATA) first.
- **P2. The ticket.** The print matches the ticket screen:
  - GSD logo left, AIC logo right, and the header lines;
  - one QR;
  - vehicle type, fee in naira, issue time, "Valid today only", ticket
    number, entry gate, and the footer.
- **P3. Width.** The ticket is drawn at **384 dots** (58 mm), because the
  broadcast reports no paper width. Note whether it fills the paper, sits on
  the left, or is cut off on the right (T29). If the POS app scales the image
  itself, note that too (T31).
- **P4. Size.** Write down `bytes` from the debug line.
  - The app never sends more than 200,000 bytes; over that it says "Printing
    failed".
  - If a smaller one fails to print, note the size (T31).
- **P5. QR.** Scan the printed QR on Check with Scan with camera (CameraX).
  It must read and show the same ticket number (T30).
- **P6. Reprint.** From Today's tickets, reprint the same ticket. It prints
  the same QR. Tapping Print twice prints two copies of the same QR; that is
  harmless.

## S. Scanning

- **S1. Camera.** On Booth or Exit, Scan with camera. Note whether the
  terminal has a usable back camera and how quickly CameraX reads a printed
  QR (T30). If it can't read one, typing the ticket number (lookup) and a
  keyboard-wedge scanner still work.

## C. Card payment (not this job's code)

- **C1.** On the booth, take a card payment. It opens the server's Monnify
  sandbox checkout in the WebView (PAY-2). The ticket becomes PAID only when
  the server confirms with Monnify. The terminal's own card payment
  (makePayment) is not used.

## After the call

Report D1–S1 with the debug lines. Then update T27–T32 in
`docs/05-known-issues.md`.
