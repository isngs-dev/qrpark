# Building the Android app

One app, one Gradle module (`android/app`). The release **build rules** live in
`android/build-logic`, an included build loaded by `android/settings.gradle.kts`;
it holds build logic only, no app code.

Adapted from eparking 359c0c1 `android/BUILDING.md`: one app instead of two,
`qrpark.*` property names, the debug and release APK tasks, and no vendor flavours.

Gradle 8.9 and **JDK 21** (the JetBrains Runtime 21 that ships with Android
Studio works; JBR 25 is too new for Gradle 8.9). There is no wrapper script;
run Gradle from Android Studio or with a local Gradle 8.9.

## Development builds

```bash
gradle -p android :app:testStandardDebugUnitTest :app:debugApk
gradle -p android/build-logic test
```

`debugApk` builds the debug APK of the **standard** build (every phone; see
"Nexgo devices" below) and writes, to the private APK folder (see "Where APKs
go" below):

- `qrpark-<versionName>-debug.apk`
- `qrpark-<versionName>-debug.apk.sha256` (check it with `sha256sum -c`)

Nothing is ever deleted, moved or overwritten there.

A debug build talks to `http://10.0.2.2:3000`, the host machine as seen from
the Android emulator, and may use cleartext to that address only:
`src/debug/res/xml/network_security_config.xml`. The main (release) config,
`src/main/res/xml/network_security_config.xml`, permits no cleartext at all.
`SourceRulesTest` checks both.

## Nexgo devices (MINO-1)

The app has two build flavours of the one app (same package, `ng.gsds.qrpark`):

| Flavour | For | APK task | APK name |
|---|---|---|---|
| `standard` | every phone, the emulator, CI | `debugApk`, `releaseApk` | `qrpark-<version>-debug.apk` (unchanged) |
| `nexgo` | Nexgo devices (the Mino 1); on any other phone it behaves as `standard` | `nexgoDebugApk`, `nexgoReleaseApk` | `qrpark-<version>-nexgo-debug.apk` |
| `morefun` | Paystack's Morefun debug terminal (MORE-1; see below); on any other device it behaves as `standard` | `morefunDebugApk`, `morefunReleaseApk` | `qrpark-<version>-morefun-debug.apk` |
| `moniepoint` | Moniepoint's P8 debug terminal (MONI-1; see below); on any other device it behaves as `standard`. No SDK, so it always exists | `moniepointDebugApk`, `moniepointReleaseApk` | `qrpark-<version>-moniepoint-debug.apk` |

The `nexgo` build prints the ticket on the Nexgo printer and scans with the
Nexgo scanner (CameraX stays the fallback), once the device's Nexgo service
has answered. It finds out at run time, never from the model.

**The Nexgo SDK is never in the repo.**
- Put the path of its `.aar` (kept outside the repo) in your own
  `android/local.properties`, which is git-ignored:
  ```
  nexgo.aar=C\:\\Dev\\nexgo-sdk-review\\Nexgo_Android_SDK_v3.08.016\\01-Smart POS SDK Library\\nexgo-smartpos-sdk-v3.08.016_20261110.aar
  ```
- **Without it**, only the `standard` flavour exists and every build
  succeeds. This is how CI builds. `nexgoDebugApk` then stops with "set
  nexgo.aar".
- **With it:**
  ```bash
  gradle -p android :app:testNexgoDebugUnitTest :app:nexgoDebugApk
  ```
- The build refuses a `nexgo.aar` inside the repo.
- **A nexgo APK embeds the SDK. Keep it private:** never publish it, attach
  it to an issue, or put it in a release.

**The APK guard** (`build-logic`, `qrpark.apkguard`) runs after every
`assemble…`, and `debugApk`, `releaseApk`, `nexgoDebugApk`, `nexgoReleaseApk`
and `install…` wait for it.

It reads the built APK's code and permissions. The build fails if:
- the **standard** APK holds any vendor class, or a vendor APK holds another
  vendor's classes (the nexgo APK no Morefun class, the morefun APK no Nexgo
  class), or our code uses another vendor's SDK;
- our code refers to any Nexgo SDK member outside the allow-list (engine,
  device info, printer, camera scanner);
- our code refers to anything that reads cards, PINs, EMV or keys, or that
  controls the system (install, reboot, clock, buttons, settings);
- our code runs processes or uses reflection, or logs anything;
- our code refers to any Morefun YSDK member outside its allow-list (see
  below);
- a vendor adapter package opens a network connection;
- a library touches the SDK;
- any permission other than INTERNET and CAMERA (and AndroidX's own) appears.

Reports go to `app/build/apk-guard/<flavour>-<kind>.txt`.

The device checks (printing, scanning, and the logcat check for the token)
are in `docs/nexgo-n86/mino1-test-plan.md`.

## Paystack's Morefun debug terminal (MORE-1)

For Paystack's test call: on their debug terminal, which runs the Morefun
YSDK, the `morefun` build prints the ticket on the terminal's printer.

- **Finding the printer.** The app looks for the YSDK print service by its
  action, `com.morefun.ysdk.service` (`PackageManager.resolveService`, with a
  `<queries>` entry), never by a package name or model. It binds to the
  service, logs in in **PAD mode (workmode 0) only**, never payment mode,
  and asks for the multiple-app printer.
- **Falling back.** If the service doesn't resolve, the bind fails, or login
  returns anything but 0 or 2, the app behaves as `standard`: the Android
  print dialog.
- **Printing.** The ticket is printed as one image (`printImage`, from
  `PaperArt.render`) at 384 dots. The YSDK reports no paper width; the one
  place to change it is `MorefunTicketPrinter.paperWidthDots()`.
  - "Sent" only when the print listener's result is 0. Every failure code
    (no paper -1005, busy -1004, …) shows "Printing failed. Tap Print to try
    again."
  - Logout happens when the ticket screen closes.
  - Every YSDK call runs off the main thread, in order.
- **Scanning** is CameraX only: no YSDK scanner.
- **Debug builds only:** after a print, the ticket screen shows one line with
  the login, `printImage` and listener codes, for the call. It shows numbers
  only, never a token.

**The YSDK jar is never in the repo.**
- Put its path (kept outside the repo) in your own `android/local.properties`:
  ```
  morefun.jar=C\:\\Dev\\private-sdk\\morefun\\mfysdk.jar
  ```
- **Without it**, the `morefun` flavour doesn't exist; CI builds `standard`
  only.
- **With it**, for the test server:
  ```bash
  gradle -p android :app:testMorefunDebugUnitTest :app:morefunDebugApk -Pqrpark.apiBaseUrl=https://<test host>
  ```
- The build refuses a `morefun.jar` inside the repo.
- **A morefun APK embeds the YSDK. Keep it private:** share it only with
  Paystack for the test call, and never publish it.

**The YSDK allow-list** (in the APK guard). Our code may use:
- `DeviceServiceEngine` `login`, `logout`, `getDevInfo` and
  `getMultipleAppPrinter`, plus `DeviceServiceEngine$Stub.asInterface` (the
  binding);
- `MultipleAppPrinter.printImage`;
- `OnPrintListener`, and `OnPrintListener$Stub` (the base class of our
  listener);
- `PrinterConfig`.

Everything else in `com.morefun.yapi` fails the build, by name where it
matters:
- card readers, PIN pad, PED, DUKPT, HSM, TPM and EMV;
- modem, network and Wi-Fi probe;
- serial port;
- install and uninstall, the clock, and other system calls;
- log recorder;
- the scanner, and `printStr` (which would send the token as text).

The device checklist for the call is `docs/morefun/more1-test-plan.md`.

## Moniepoint's P8 debug terminal (MONI-1)

For Moniepoint's test call: on their P8 debug terminal, the `moniepoint`
build prints the ticket through the Moniepoint POS app's print broadcast.

- **No Moniepoint SDK (option B).** The build holds no PaaP SDK code. The
  SDK's `initialize()` copies the terminal's data, the agent PIN included,
  from the POS app into the calling app's own storage, whatever its flags
  say. So nothing is added to `local.properties`, nothing is downloaded, and
  the flavour always exists. The APK guard fails the build if any
  `com.moniepoint` class or reference appears, the moniepoint APK included.
- **One class sends.** `MoniepointPrintBroadcast`
  (`app/src/moniepoint/.../moniepoint/MoniepointPrintBroadcast.kt`) builds
  the payload and sends the broadcast. Switching to the SDK later changes
  that class only.
- **Wire format: PaaP SDK 1.0.13 only** (known issue T32):
  - action `com.teamapt.moniepointpos.ACTION_PRINT`;
  - `PRINT_DATA` = `[{"type":"IMAGE","value":"<Base64 PNG>","items":[]}]`
    (Gson's escaping: `=` as `=`);
  - `RECEIPT_IDENTIFIER` = `Moniepoint PaaP sdk`.

  A fixture test pins it (`app/src/testMoniepoint`).
- **Finding the printer.** The receiver is found by its action
  (`PackageManager.queryBroadcastReceivers`, with a `<queries>` entry), never
  by a package name or model. Exactly one package must answer. None or
  several means the app behaves as `standard`: the Android print dialog.
- **Printing.**
  - The ticket goes as one image: `PaperArt.render` at 384 dots, then PNG,
    then Base64. The one place to change the width is
    `MoniepointTicketPrinter.paperWidthDots()`.
  - Over 200,000 bytes nothing is sent ("Printing failed").
  - **The terminal reports no result.** So the screen says "Sent to the
    printer. The terminal gives no confirmation: if no ticket came out, tap
    Print again.", never "printed", and Print stays available.
- **Scanning** is CameraX only.
- **Permission.** The moniepoint build alone adds
  `com.teamapt.moniepointpos.SHARE_DATA`, the POS app's own permission (its
  protection level is unknown: T27). Every other build keeps INTERNET and
  CAMERA only, and the guard checks it.
- **Cleartext** stays off. The guard checks the built manifest of every
  build: `networkSecurityConfig` present, `usesCleartextTraffic` never true.
- **Debug builds only:** after a print, one line `receivers <n> · bytes <n>`,
  numbers only.

```bash
gradle -p android :app:testMoniepointDebugUnitTest :app:moniepointDebugApk -Pqrpark.apiBaseUrl=https://<test host>
```

The device checklist for the call is `docs/moniepoint/moni1-test-plan.md`.

## Build properties

| Property | Meaning | Default |
|---|---|---|
| `qrpark.apiBaseUrl` | The backend the app talks to, baked in as `BuildConfig.API_BASE_URL` | `http://10.0.2.2:3000` |
| `qrpark.signing.storeFile` | Path to the release keystore | none |
| `qrpark.signing.storePassword` | Its password | none |
| `qrpark.signing.keyAlias` | The key's alias | none |
| `qrpark.signing.keyPassword` | The key's password | none |

Pass the address on the command line (`-Pqrpark.apiBaseUrl=https://…`). The
signing properties go in **your own** `~/.gradle/gradle.properties`, **never**
in the repo (see "The signing key" below).

## Where APKs go

Every APK task (`debugApk`, `releaseApk`, `nexgoDebugApk`, `nexgoReleaseApk`,
`morefunDebugApk`, `morefunReleaseApk`) writes the APK and its `.sha256` to
one folder **outside the repo**, so `gradle clean` never touches them:

- `qrpark.apkDir` in your own `android/local.properties` (or
  `-Pqrpark.apkDir=...`), for example `qrpark.apkDir=C\:\\Dev\\private-apks`;
- if unset: `C:\Dev\private-apks` on Windows, `~/private-apks` elsewhere (CI);
- a folder inside the repo is refused; a missing folder is created.

Rules:
- **Never deleted, moved or overwritten.** Old builds stay until you remove
  them yourself.
- **Same name already there:** if it is byte-identical, nothing is written
  ("already there"); if it differs, the build stops and names the file.
- **Uncommitted builds** carry a time stamp, so they never collide:
  `qrpark-<versionName>-<UTC yyyyMMddTHHmm>-<kind>.apk`, for example
  `qrpark-0.4.0-b30-8389b8b-dirty-20261130T1836-morefun-debug.apk`.
  Committed builds keep the plain name.
- Nexgo and Morefun APKs embed their SDK: the folder is private. Never sync
  it to a shared drive or attach its files anywhere, except a Morefun APK
  shared with Paystack for the test call.

Cost: about 15 MB (morefun), 25 MB (standard) and 28–37 MB (nexgo) per debug
build, kept until you prune them by hand.

## Version numbers

- `versionCode` = the number of commits on `HEAD` (`git rev-list --count
  HEAD`). A build with uncommitted changes is numbered as the next commit
  (count + 1), so it installs over every build before it.
- `versionName` = `<app version>-b<versionCode>-<short commit>`, for example
  `0.4.0-b7-1e1b858`; a build with uncommitted changes ends in `-dirty`.
  **Never hand out a `-dirty` build.**

## Release builds

```bash
gradle -p android :app:releaseApk -Pqrpark.apiBaseUrl=https://<your backend>
```

`releaseApk` builds the signed release and writes, to the private APK folder:

- `qrpark-<versionName>-release.apk`
- `qrpark-<versionName>-release.apk.sha256` (check it with `sha256sum -c`)

Nothing is ever deleted, moved or overwritten there.
Build release APKs from a clean, committed checkout: a `-dirty` name means
uncommitted changes went in.

Before any release build, `checkReleaseConfig` stops it, listing every
problem at once, when:

- the address is not `https://…` (the emulator default included);
- the clone is shallow or has no git history (the commit count would be
  wrong; fix with `git fetch --unshallow`);
- any of the four signing properties is missing, or the keystore file does
  not exist. **There is no fallback to the debug key**: without the
  properties no release signing exists at all.

A release build has no cleartext at all: its network config
(`src/main/res/xml/network_security_config.xml`) allows https only, and the
emulator exception lives in the debug source set. `SourceRulesTest` checks
both, and the Sprint 4c evidence shows it on a signed release APK with aapt2.

## The signing key (yours, made once, by hand)

**You make and keep this key yourself.** It is never in the repo, in chat or
in an email, and nobody else needs it. Every release build must be signed
with the same key: a device only accepts an update signed like the build
already installed. Lose the key and every device has to uninstall the app
(losing its sign-in) before a new build installs.

1. Create it outside the repo, in your user folder. keytool asks for the
   password; with PKCS12 the key password is the same. On Windows, with
   Android Studio's JDK:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.qrpark-signing"
   & "$env:USERPROFILE\.jdks\jbr-21.0.11\bin\keytool.exe" -genkeypair -v `
     -keystore "$env:USERPROFILE\.qrpark-signing\qrpark-release.jks" `
     -storetype PKCS12 -alias qrpark-release `
     -keyalg RSA -keysize 4096 -validity 3650 `
     -dname "CN=QR Parking release builds, C=NG"
   ```

2. Put the four properties **only** in your own
   `C:\Users\<you>\.gradle\gradle.properties` (forward slashes in the path):

   ```properties
   qrpark.signing.storeFile=C:/Users/<you>/.qrpark-signing/qrpark-release.jks
   qrpark.signing.storePassword=<the password you typed>
   qrpark.signing.keyAlias=qrpark-release
   qrpark.signing.keyPassword=<the same password>
   ```

3. Back up the `.jks` file **and** its password together, somewhere safe and
   offline (for example a password-manager entry with the file attached).
   `*.jks`, `*.p12` and `*.keystore` are git-ignored as a safety net, not as
   the place to keep it.

4. Build with `releaseApk` (above) and keep the `.sha256` beside the APK.

## Running on the emulator

1. `docker compose up -d` (Postgres and Redis).
2. The backend, with background jobs on (they are on unless `DISABLE_JOBS=1`):
   `cd backend && npm run build && node --env-file=.env dist/main.js`.
3. The emulator: `emulator -avd Medium_Phone` (use `-no-snapshot` if a
   restored snapshot leaves the system half-started).
4. `adb install -r <your APK folder>/qrpark-<versionName>-debug.apk`.

Sign in with a test account from the seed (`entry-1` for Entry mode). Test
passwords live only in your own `backend/.env`.

## The fake Paystack app (TERM-2, emulator only)

`android/fake-paystack` is a **fake** of Paystack's terminal app, to test how our
booth app behaves around it. It has Paystack's package name
(`com.paystack.pos`), so it must never be installed on a real terminal; on
anything but the emulator it closes at once. It takes no card and no money: its
buttons tell a test's fake Paystack at `10.0.2.2:3101` who paid, and choose what
goes back to our app.

It is a Gradle build of its own. Our build does not name it, so it is never in
our APK and never written to the private APK folder:

```
gradle -p android/fake-paystack assembleDebug
```

It needs `sdk.dir` in `android/fake-paystack/local.properties` (git-ignored). It
proves our side only, never how Paystack's real app behaves.
