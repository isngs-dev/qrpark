# 07 — Deploying to DigitalOcean (Sprint 6a)

One droplet runs everything: Caddy (HTTPS), the api, the Admin Portal,
PostgreSQL 16 and Redis, with Docker Compose (`compose.prod.yml`). This is the
**test** environment; Paystack **test** keys only.

> **Status.** Every step below that runs on the droplet, in GoDaddy or in
> GitHub is **written but not run yet**. What was proved on a local rehearsal
> of the same compose file is listed in `.evidence/sprint-6a.txt` (local, not
> in git) and summarised at the end of this page.

Rules that hold throughout:

- **No secret is ever printed, pasted in chat, committed, or put in a ticket.**
  Secrets are made on the server with `openssl` straight into
  `/opt/qrpark/.env` (mode 600, owner `deploy`). The few you must type (the
  Paystack test key, the seed passwords) are typed at a hidden prompt.
- The droplet's address, host names and e-mail are **values in `.env`**
  (`DROPLET_IP`, `API_HOST`, `ADMIN_HOST`, `ACME_EMAIL`), not written in any
  file in git. Below, `<DROPLET_IP>` means that address.
- Names used here: host names `qrpark-api.gsds.com.ng` (api) and
  `qrpark-admin.gsds.com.ng` (portal); SSH key `qrpark_do`; deploy user
  `deploy`; checkout `/opt/qrpark`; backups `/var/backups/qrpark`.

---

## 1. The droplet and the Project — *not run yet (the droplet exists)*

The droplet already exists (Ubuntu 24.04, 2 vCPU / 4 GB / 120 GB, London),
created with the SSH key **`qrpark_do`**. In the DigitalOcean control panel,
put it in a Project named **QR Parking** (Projects → New Project, then Move
resources). Write its address only into your password manager and, later, into
`/opt/qrpark/.env` as `DROPLET_IP`.

On your laptop the private key is `%USERPROFILE%\.ssh\qrpark_do`.

## 2. First login, the deploy user, SSH — *not run yet*

From Windows PowerShell:

```powershell
ssh -i $HOME\.ssh\qrpark_do root@<DROPLET_IP>
```

On the droplet, as root:

```bash
apt-get update && apt-get -y upgrade
adduser --gecos "" deploy                 # set a strong password: it is for sudo only, keep it in your password manager
usermod -aG sudo deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
install -m 600 -o deploy -g deploy /root/.ssh/authorized_keys /home/deploy/.ssh/authorized_keys
```

In a **second** PowerShell window, check that `deploy` can sign in before
locking root out:

```powershell
ssh -i $HOME\.ssh\qrpark_do deploy@<DROPLET_IP>
```

Then, as root, turn off password and root logins:

```bash
cat > /etc/ssh/sshd_config.d/10-qrpark.conf <<'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
EOF
sshd -t && systemctl reload ssh
```

Open a third session as `deploy` to confirm it still works, and check that
`ssh root@<DROPLET_IP>` is now refused. From here on, work as `deploy`
(`sudo` when needed).

## 3. Firewall and security updates — *not run yet*

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443        # HTTPS (tcp, and udp for HTTP/3)
sudo ufw enable
sudo ufw status verbose   # 22, 80, 443 only

sudo apt-get install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades   # answer Yes: security updates install by themselves
```

Docker writes its own firewall rules for published ports, around ufw. Only
Caddy publishes ports, and only 80 and 443, which ufw allows anyway. Postgres
and Redis publish nothing (compose.prod.yml), so nothing else is reachable.

## 4. Docker — *not run yet*

Install Docker Engine and the Compose plugin from Docker's own apt repository
(the steps at https://docs.docker.com/engine/install/ubuntu/), then:

```bash
sudo usermod -aG docker deploy    # log out and back in afterwards
docker compose version
```

Membership of the `docker` group is equivalent to root: only `deploy` has it.

## 5. The code: a read-only deploy key — *not run yet*

The droplet reads the private repository **isngs-dev/qrpark** with a deploy
key made **on the server**. No personal token is ever used.

```bash
ssh-keygen -t ed25519 -f ~/.ssh/qrpark_repo -N "" -C "qrpark droplet (read-only)"
cat ~/.ssh/qrpark_repo.pub          # the PUBLIC half only
cat >> ~/.ssh/config <<'EOF'
Host github.com
  IdentityFile ~/.ssh/qrpark_repo
  IdentitiesOnly yes
EOF
```

In GitHub: **isngs-dev/qrpark → Settings → Deploy keys → Add deploy key**,
title `qrpark droplet`, paste the public half, **leave "Allow write access"
unticked**. Then:

```bash
sudo install -d -o deploy -g deploy /opt/qrpark
git clone git@github.com:isngs-dev/qrpark.git /opt/qrpark
```

## 6. Secrets: `/opt/qrpark/.env` — *not run yet*

Every secret is generated here, into the file, and never shown. The names (no
values) are listed in `docs/08-secrets-and-go-live.md`.

```bash
cd /opt/qrpark
umask 077
{
  echo "API_HOST=qrpark-api.gsds.com.ng"
  echo "ADMIN_HOST=qrpark-admin.gsds.com.ng"
  echo "SITE_CODE=garki-test"
  echo "SITE_NAME=Garki International Market (test)"
  echo "QRPARK_TAG=$(git rev-parse --short HEAD)"
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 32)"
  echo "REDIS_PASSWORD=$(openssl rand -hex 32)"
  echo "JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
  echo "QRPARK_CLIENT_ADDRESS_SECRET=$(openssl rand -hex 32)"
} > .env
chmod 600 .env
```

Then the values you type (hidden; nothing appears on screen or in the shell
history):

```bash
cd /opt/qrpark
for name in DROPLET_IP ACME_EMAIL; do
  read -r -p "$name: " v && echo "$name=$v" >> .env
done
read -r -s -p "Paystack TEST secret key (sk_test_...): " v && echo && echo "PAYSTACK_SECRET_KEY=$v" >> .env; unset v
grep -c '^PAYSTACK_SECRET_KEY=sk_test_' .env    # must print 1: the backend starts with no other key
ls -l .env                                      # -rw------- deploy deploy
```

`QRPARK_CLIENT_ADDRESS_SECRET` (T13) is made **once, here**, and the same
value goes to both the api and the portal through compose.prod.yml.

Paystack: qrpark has **its own Paystack test business**. Nothing points at
eparking's test business or its webhook.

## 7. DNS in GoDaddy — *not run yet*

DNS for **gsds.com.ng** is served by GoDaddy (nameservers
`ns57.domaincontrol.com` and `ns58.domaincontrol.com`). Add **two A records in
GoDaddy DNS**:

1. GoDaddy → **Domains → gsds.com.ng → DNS → Add New Record**.
2. Type **A**, Name **qrpark-api**, Value **`<DROPLET_IP>`**, TTL **600** (custom, seconds). Save.
3. Type **A**, Name **qrpark-admin**, Value **`<DROPLET_IP>`**, TTL **600**. Save.

**Check before starting Caddy.** Caddy asks Let's Encrypt for certificates as
soon as it starts, so both names must already answer with the droplet's
address. From Windows PowerShell, asking GoDaddy's own nameserver:

```powershell
Resolve-DnsName qrpark-api.gsds.com.ng   -Server ns57.domaincontrol.com -Type A
Resolve-DnsName qrpark-admin.gsds.com.ng -Server ns57.domaincontrol.com -Type A
```

Both must show `IPAddress` equal to `<DROPLET_IP>`. Repeat with
`-Server ns58.domaincontrol.com`. Only then go on to step 8's
`up -d caddy`. (On the droplet the same check is
`dig +short A qrpark-api.gsds.com.ng @ns57.domaincontrol.com`.)

**If DNS is delayed**, use sslip.io names, which answer by themselves: in
`.env` set `API_HOST=api.<dashed-ip>.sslip.io` and
`ADMIN_HOST=admin.<dashed-ip>.sslip.io` (for example `api.10-0-0-1.sslip.io`
for 10.0.0.1). Switch back to the real names later by editing `.env` and
running `docker compose -f compose.prod.yml up -d caddy portal` (the portal's
api address follows `API_HOST`).

## 8. Build and start — *not run yet*

```bash
cd /opt/qrpark
docker compose -f compose.prod.yml build
docker compose -f compose.prod.yml up -d postgres redis migrate api portal
docker compose -f compose.prod.yml ps        # migrate: exited (0); api, portal: healthy
docker compose -f compose.prod.yml logs migrate | tail -5     # "All migrations have been successfully applied."
# after the DNS check of step 7:
docker compose -f compose.prod.yml up -d caddy
docker compose -f compose.prod.yml logs caddy | grep -i "certificate obtained"
```

Then from your laptop: `https://qrpark-api.gsds.com.ng/health` answers
`{"status":"ok",...}` and `https://qrpark-admin.gsds.com.ng/login` shows the
sign-in page.

## 9. Seeding — *not run yet*

The seeds run in the compose **`seed`** service: the api image, on the
internal network only (no database connection from outside the server). Only
this service receives the `SEED_*` passwords; the long-running api never
does. Type each password from your password manager at a hidden prompt. The
seed refuses anything else before it writes anything:

- 12 characters or more, not a common or obvious one (not containing the
  username, "password", "admin", "qrpark" or "garki");
- **none of these characters: `$` `#` `'` `"` `` ` `` `\` or a space.** Docker
  Compose reads `$` in `.env` as a variable and `#` as a comment, and quotes,
  backslash and spaces change the value, so such a password would be stored
  mangled and the account could not sign in. Letters, digits and other
  punctuation (for example `- _ . ! @ % ^ & * + = : ; , ? /`) are fine.

```bash
cd /opt/qrpark
read -r -p "Admin username: " v && echo "SEED_ADMIN_USERNAME=$v" >> .env
read -r -p "Admin display name: " v && echo "SEED_ADMIN_NAME=$v" >> .env
for name in SEED_ADMIN_PASSWORD SEED_ENTRY_PASSWORD SEED_BOOTH_PASSWORD SEED_EXIT_PASSWORD; do
  read -r -s -p "$name: " v && echo && echo "$name=$v" >> .env
done; unset v

docker compose -f compose.prod.yml --profile seed run --rm seed node dist/seed-site.js
docker compose -f compose.prod.yml --profile seed run --rm seed node dist/seed-test-data.js   # test site only
```

The output names what was created and never shows a password. A second run
creates nothing and never changes an existing account's password.

**Then remove the passwords from the server**, at once:

```bash
sed -i '/^SEED_/d' /opt/qrpark/.env
grep -c '^SEED_' /opt/qrpark/.env      # must print 0
```

Sign in to the portal as the admin and change the admin's password:
**Operators → your own row → Set password** (this ends your session; sign in
again with the new one). Hand each operator password over in person.

## 10. Paystack webhook (test) — *not run yet*

In **qrpark's own** Paystack test business: Settings → API Keys & Webhooks →
**Test Webhook URL** = `https://qrpark-api.gsds.com.ng/paystack/webhook`. Every
webhook's signature is verified with the test secret key; without the webhook,
card payments are still confirmed by the delayed checks and the sweep.

## 10b. Payment provider: Paystack or Monnify (PAY-2) — *not run yet*

The server, not the app, picks the card gateway for **new** card payments:
`PAYMENT_PROVIDER=paystack` (the default) or `monnify`. Any other value stops
the api from starting. Each payment remembers its own gateway and is always
confirmed through it, so an open Paystack payment is still checked with
Paystack after a flip to Monnify, and the other way round. Sandbox and test
keys only: a live Monnify key (`MK_PROD_`) stops the api, and the Monnify base
URL is fixed to the sandbox in code.

**Set the Monnify sandbox keys** (once). Use the same hidden-prompt pattern as
section 6; no value is ever echoed:

```bash
cd /opt/qrpark
read -r -s -p "Monnify SANDBOX API key (MK_TEST_...): " v && echo && echo "MONNIFY_API_KEY=$v" >> .env; unset v
read -r -s -p "Monnify SANDBOX secret key: " v && echo && echo "MONNIFY_SECRET_KEY=$v" >> .env; unset v
read -r -s -p "Monnify SANDBOX contract code: " v && echo && echo "MONNIFY_CONTRACT_CODE=$v" >> .env; unset v
echo "MONNIFY_REDIRECT_URL=https://qrpark-api.gsds.com.ng/monnify/return" >> .env
grep -c '^MONNIFY_API_KEY=MK_TEST_' .env    # must print 1
```

**Flip to Monnify for a Moniepoint test:**

1. In the portal, **Transactions**: make sure no card payment is PENDING (wait
   for any open one to end, or cancel it at the booth).
2. Set it, then restart the api:
   ```bash
   sed -i 's/^PAYMENT_PROVIDER=.*/PAYMENT_PROVIDER=monnify/' .env
   grep -q '^PAYMENT_PROVIDER=' .env || echo 'PAYMENT_PROVIDER=monnify' >> .env
   docker compose -f compose.prod.yml --env-file .env up -d api
   ```
3. Check: `docker compose -f compose.prod.yml logs --tail=20 api` shows a
   clean start; the portal's **Settings** shows "Payment provider: monnify" and
   "Monnify mode: sandbox".
4. One TEST card payment at a booth: the checkout opens on
   `sandbox.sdk.monnify.com`; after paying, the booth shows Paid. In sandbox,
   Monnify sends no signed webhook: the payment is confirmed by our verify when
   the customer returns, by the delayed checks, and by the sweep.

**Flip back to Paystack:** `PAYMENT_PROVIDER=paystack` the same way, then
restart the api. **Keep the Monnify keys in `.env`** until every Monnify card
payment has ended (none PENDING; the last late check runs up to 45 minutes
after a Monnify payment started): those payments are still checked through
Monnify. Without its keys, an open Monnify payment stays PENDING with an
ERROR `PROVIDER_NOT_CONFIGURED` in the log, and is never marked paid.

**Pass payments follow the same setting (PASS-2c).** The pass pay page and
"Pay by card or bank transfer now" open their checkout with the gateway
`PAYMENT_PROVIDER` names, and each pass payment is checked only with its own
gateway, like a ticket's. Before a flip, also check the portal's **Passes**
list for a pass whose page shows "An online payment is in progress"; keep
the old gateway's keys until it has ended (a Paystack pass payment is
re-checked for up to 8 hours after it started).

**Paystack for passes, in the Paystack dashboard (test, then live):**

- **Transaction charges: the market bears them.** The dashboard's option to
  pass transaction charges on to customers stays **off** (find it in the
  dashboard's settings; the menu path was not checked for this document). If it were on,
  Paystack would add its fee to what the holder pays; our check sees
  `requested_amount` differ from the amount paid and never marks it PAID (the
  attention list, OVER_PAYMENT).
- The checkout offers only **card** and **bank transfer** (`channels`
  `["card","bank_transfer"]`, sent with every pass checkout); any other
  channel Paystack reports goes to the attention list.
- **Minimum amount.** Paystack's API reference (Introduction → Supported
  currency, https://paystack.com/docs/api/, read 2026-12-14) lists the
  minimum for NGN as "₦ 50.00". The backend uses that figure:
  `PAYSTACK_MIN_KOBO = 5000` in `backend/src/paystack/pass-verdicts.ts`.
  Below it, pay online is not offered for that period and the pass page says
  why; cash is still taken. (Monnify's floor stays ₦20, `MONNIFY_MIN_KOBO`.)
  The site's own minimum-amount setting (off by default) is separate and
  still applies on top.
- The Paystack webhook (§10) only asks for a verify for a pass payment; it
  never settles one.

**Monnify webhook** (production only; sandbox sends none signed): in the
Monnify dashboard, Developers → Webhook URLs → Transaction Completion =
`https://qrpark-api.gsds.com.ng/monnify/webhook`. Optionally
`MONNIFY_WEBHOOK_IPS=35.242.133.146` (the address in Monnify's docs). A webhook
never marks a payment paid by itself: it only triggers a verify.

## 10c. Pass emails through SendGrid (PASS-2b) — *not run yet*

Pass payment links and pass receipts are emailed from
`passes@gsds.com.ng` through SendGrid's v3 Mail Send API (one HTTPS POST from
the api; no SendGrid library). The sender **name** is the site's receipt
organisation name (else its display name), edited in the portal; never
"E-Parking". Email is **off** until you turn it on: with `MAIL_DELIVERY=off`
nothing is sent, Send link answers "Email is turned off on this server", and a
receipt is recorded "email is off on this server".

**The five names** (values only in `/opt/qrpark/.env`; compose.prod.yml passes
each through as `${NAME:-}`, never a value):

| Name | When | Value |
|---|---|---|
| `MAIL_DELIVERY` | always (default `off`) | `off`, `sendgrid-sandbox` (SendGrid checks each message and never delivers it), or `sendgrid` (delivered). Anything else stops the api. |
| `SENDGRID_API_KEY` | not `off` | A **restricted** key, Mail Send only. Hidden prompt. |
| `MAIL_FROM_ADDRESS` | not `off` | `passes@gsds.com.ng` |
| `PASS_PAY_URL` | not `off` | `https://qrpark-api.gsds.com.ng/pay`: must be exactly `https://<API_HOST>/pay`, or the api does not start |
| `SENDGRID_EVENT_PUBLIC_KEY` | for delivery and bounce status | The Signed Event Webhook's verification key (base64). Without it every event is refused (401) and emails stay "sent, waiting for delivery". |

The api refuses to start when `MAIL_DELIVERY` is not `off` and the key, the
from-address or `PASS_PAY_URL` is missing, or `PASS_PAY_URL` is not https on
`API_HOST`. It calls only `https://api.sendgrid.com`.

**Check the existing DNS first. Add records; never replace or delete one.**
`gsds.com.ng` already carries the company's own mail (MX, SPF, maybe DKIM
and DMARC). Before adding anything, in GoDaddy → DNS, write down every
existing `MX`, `TXT` (especially one starting `v=spf1`), `_dmarc` and
`_domainkey` record. SendGrid's records are new CNAMEs under their own names
and do not touch the company's mail. **If a `_dmarc` record already exists,
leave it as it is** (do not add a second one: two DMARC records break DMARC).
Never edit the root `v=spf1` record for SendGrid: the `em####` CNAME handles
SendGrid's SPF on its own name.

**Domain authentication** (in SendGrid and GoDaddy; you do this, not the
server):

1. SendGrid → Settings → Sender Authentication → **Authenticate Your Domain**.
   DNS host: GoDaddy. Domain: `gsds.com.ng` (or the subdomain agreed).
   **Link branding: No.**
2. SendGrid shows 3 CNAME records: `em####`, `s1._domainkey` and
   `s2._domainkey`. **Add** them in GoDaddy → DNS (after the check above),
   then press **Verify** in SendGrid. They provide SPF (through the `em`
   subdomain's return path) and DKIM.
3. Only if there is **no** `_dmarc` record yet: add a TXT record `_dmarc` with
   `v=DMARC1; p=none; rua=mailto:<your address>`. Tighten to `quarantine`
   later.
4. Settings → **Tracking**: **Click Tracking OFF** and **Open Tracking OFF**
   account-wide. The api also turns click, open, subscription and Google
   Analytics tracking off in every message (`tracking_settings`), so a
   dashboard change can never rewrite the payment link.
5. Settings → API Keys → Create → **Restricted Access**: Mail Send = Full
   Access, nothing else.
6. Settings → Mail Settings → **Event Webhook**:
   - Post URL `https://qrpark-api.gsds.com.ng/sendgrid/events`;
   - events: Delivered, Bounced, Dropped, Deferred, Spam Reports;
   - **Signed Event Webhook: on**; copy the verification key.

**Into `.env`** (the keys at a hidden prompt; nothing appears on screen):

```bash
cd /opt/qrpark
grep -q '^MAIL_DELIVERY=' .env || echo 'MAIL_DELIVERY=off' >> .env
grep -q '^MAIL_FROM_ADDRESS=' .env || echo 'MAIL_FROM_ADDRESS=passes@gsds.com.ng' >> .env
grep -q '^PASS_PAY_URL=' .env || echo 'PASS_PAY_URL=https://qrpark-api.gsds.com.ng/pay' >> .env
read -r -s -p "SendGrid restricted API key (Mail Send only): " v && echo && echo "SENDGRID_API_KEY=$v" >> .env; unset v
read -r -s -p "SendGrid Event Webhook verification key: " v && echo && echo "SENDGRID_EVENT_PUBLIC_KEY=$v" >> .env; unset v
grep -c '^SENDGRID_API_KEY=SG\.' .env             # must print 1 (counts only; never print the line)
grep -c '^SENDGRID_EVENT_PUBLIC_KEY=MFkw' .env    # must print 1: a P-256 key in base64 starts MFkw
```

**Turn it on**, one step at a time, each checked before the next:

1. `sed -i 's/^MAIL_DELIVERY=.*/MAIL_DELIVERY=sendgrid-sandbox/' .env`, then
   `docker compose -f compose.prod.yml up -d api`. The log shows a clean
   start. A test pass's Send link answers "sent"; nothing arrives (sandbox).
2. `MAIL_DELIVERY=sendgrid` the same way. Then the owner's inbox test
   (`.evidence/PASS-2-plan.md` §11): the link arrives in the inbox with the
   market's name, opens `/pay`, the payment is confirmed and the receipt
   arrives; a non-existent address shows "bounced" on the pass page.

**Test email (PASS-2c).** Portal → Configuration → **Test email** sends ONE
fixed message (nothing about any pass) to one address on the sending domain
(`@gsds.com.ng`, from `MAIL_FROM_ADDRESS`). To allow another address (the
owner's own inbox for the go-live test), add it to `.env`, comma-separated,
then `up -d api`:

```bash
grep -q '^MAIL_TEST_ALLOW=' .env || echo 'MAIL_TEST_ALLOW=' >> .env
nano .env    # MAIL_TEST_ALLOW=owner@example.com   (addresses only; anything else stops the api)
docker compose -f compose.prod.yml exec -T api printenv MAIL_TEST_ALLOW    # after up -d api: the same addresses
```

`compose.prod.yml` passes `MAIL_TEST_ALLOW` to the api from DEPLOY-4 on
(`${MAIL_TEST_ALLOW:-}`: unset or empty means the sending domain only). On
eec437d and earlier it was not passed, so the line in `.env` did nothing.
`backend/src/compose-env.test.ts` fails if a mail, pass-link or gateway name
the backend reads is not passed to the api.

At most 3 an hour per admin and 10 a day for the market; each one is in the
audit log ("Test email"). The answer is said as it is: sent (SendGrid
accepted it; in `sendgrid-sandbox` it is checked and never delivered),
refused, or "Email is off on this server". Use it after step 1 and after
step 2 above, before sending any pass link.

**Pay at the desk needs `PASS_PAY_URL` even while email is off.** "Pay by
card or bank transfer now" draws `PASS_PAY_URL#token` as a QR, so set
`PASS_PAY_URL=https://qrpark-api.gsds.com.ng/pay` (the `grep -q` line above)
whatever `MAIL_DELIVERY` is; without it the pass page says pay now is not
available and why. The api refuses to start if it is set to any other host
than `https://<API_HOST>/pay`.

**Turn it off:** `MAIL_DELIVERY=off` and `up -d api`. Links already sent keep
working until they expire or are revoked; receipts due while off are recorded
"email is off on this server" and can be sent again once it is on.

**Never** paste a link, the key or a log line holding an address into chat or
a ticket. Check the logs for a token with the first 8 characters only, typed
by hand: `docker compose -f compose.prod.yml logs api | grep -c <8 characters>`
→ 0.

**Renewal reminder (PASS-4).** The api emails each pass holder once, 7 days
before the pass's last valid day (hourly, 09:00-18:00 Lagos), while
`MAIL_DELIVERY` is not `off`. No new setting or key. The log has one line per
run, counts only: `pass-reminders: due=N queued=M`.

**Before the first `up -d api` of the release that brings it (0014)**, and
before turning email on, see who the first run would email: the count and the
email DOMAINS only (no name, address or plate). Run it after the migration,
with the api still stopped:

```bash
docker compose -f compose.prod.yml exec -T postgres psql -U qrpark -d qrpark -Atc "WITH latest AS (SELECT DISTINCT ON (pp.pass_id) pp.pass_id, pp.end_date FROM pass_period pp JOIN pass p ON p.id = pp.pass_id WHERE pp.status::text IN ('PAID','IMPORTED') AND pp.end_date IS NOT NULL AND p.cancelled_at IS NULL ORDER BY pp.pass_id, pp.end_date DESC, pp.seq DESC), due AS (SELECT lower(split_part(p.email, '@', 2)) AS domain FROM latest l JOIN pass p ON p.id = l.pass_id WHERE l.end_date BETWEEN lagos_today() AND lagos_today() + 7 AND btrim(p.email) <> '') SELECT (SELECT count(*) FROM due) || ' due | ' || coalesce((SELECT string_agg(domain || ' ' || n, ', ' ORDER BY n DESC, domain) FROM (SELECT domain, count(*) n FROM due GROUP BY domain) d), 'no domains')"
```

It prints e.g. `3 due | gmail.com 2, yahoo.com 1`. **STOP** if a domain is a
made-up test one (`example.com`, `test.com`, `*.test`, `*.invalid`, a typo):
those addresses bounce, and bounces count against the SendGrid account we
share. Fix or cancel those passes first, or keep `MAIL_DELIVERY=off` (nothing
is recorded while it is off, so the reminders still go once it is on, for
passes still in their window). Run it again before every switch from `off`.

## 10d. The card terminal key (TERM-1) — *not run yet; not before the owner says so*

Card on terminal needs its own key, from **E-Parking Solution's** Paystack
business: a **restricted** key with Terminals Write and Payment Requests Write
only. Mode `test` takes `rk_test_...` (or nothing); mode `live` takes only
`rk_live_...`, and only with the owner's written go. No webhook is set or
changed: the backend only asks. Without a key the button is never offered.

```bash
cd /opt/qrpark
read -r -s -p "Terminal key (hidden): " v && echo && echo "PAYSTACK_TERMINAL_KEY=$v" >> .env; unset v
echo "PAYSTACK_TERMINAL_MODE=test" >> .env
grep -c '^PAYSTACK_TERMINAL_KEY=' .env; grep -cE '^PAYSTACK_TERMINAL_KEY=rk_test_[^[:space:]]+$' .env   # 1 and 1
grep -c '^PAYSTACK_TERMINAL_MODE=' .env                                                                 # 1
```

Then in the portal: the customer code (Configuration, Card terminal), each
booth's terminal (Configuration, Locations; check the name Paystack gives it),
and last the switch (off until then). In mode `live` every portal page has the
red LIVE CARD PAYMENTS bar, whether the switch is on or not. Api and portal go
up together: an older api does not say its mode, and the portal then warns
"Could not check whether the card terminals are LIVE". A wrong key or mode stops the api at start and names
the variable, never the value.

## 11. Backups — *not run yet on the server (proved locally)*

```bash
sudo install -d -m 700 -o deploy -g deploy /var/backups/qrpark
sudo cp /opt/qrpark/deploy/systemd/qrpark-backup.service /opt/qrpark/deploy/systemd/qrpark-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now qrpark-backup.timer
sudo systemctl start qrpark-backup.service          # a first backup now
ls -l /var/backups/qrpark                           # -rw------- deploy deploy qrpark-<UTC stamp>.dump and qrpark-receipts-<UTC stamp>.tar.gz
systemctl list-timers qrpark-backup.timer           # next run: 02:30 Lagos time
/opt/qrpark/deploy/restore-check.sh                 # restores the newest dump into a scratch database, compares every table's row count, and checks every receipt comes back
```

`backup.sh`: `pg_dump` (custom format, compressed) inside the postgres
container, checked readable before it is kept, mode 600, 14 days kept, prints
nothing unless it fails (then one line naming the failed step, in
`journalctl -u qrpark-backup`).

PASS-1: right after the dump, `backup.sh` archives the pass receipt images
(the `receipts` volume, mounted only into the api at `/data/receipts`,
`RECEIPTS_DIR`) as `qrpark-receipts-<same stamp>.tar.gz`, checked readable,
mode 600, kept 14 days like the dumps. Taken after the dump, so every receipt
row in a dump has its file. `restore-check.sh` unpacks the archive of the same
stamp into a temporary directory and checks that every receipt row of the
restored database has its file with the recorded SHA-256 (counts only; never
a file name or content). Proved locally on throwaway containers (PASS-1
evidence): a receipt deleted from the volume came back from the backup; a
damaged one was reported (exit 1).

**Copy dumps off the server** (weekly at least, and before any risky change),
from Windows PowerShell:

```powershell
scp -i $HOME\.ssh\qrpark_do "deploy@<DROPLET_IP>:/var/backups/qrpark/qrpark-*" D:\qrpark-backups\
```

Keep them on an encrypted drive (BitLocker): a dump holds every ticket,
payment, account name and password hash, and (PASS-1) pass holders' names,
phones and emails; a receipts archive holds their receipt images.

**Restoring after a disaster** (data written after the dump is lost):
stop the api and portal, drop and recreate the `qrpark` database, then
`docker exec -i qrpark-postgres-1 pg_restore -U qrpark -d qrpark --no-owner < <dump>`,
then (PASS-1) put the receipts back from the archive of the same stamp:
`docker compose -f compose.prod.yml run --rm --no-deps -T --entrypoint sh api -c 'tar -xzf - -C /data/receipts' < <receipts archive>`,
start the api and portal, check `/health` and the portal's dashboard, and open
one pass's receipt in the portal.

## 12. Updating and rolling back

The order below is the one that worked on 2026-12-10 (DEPLOY-2: 8da2357 →
cd2b41c; reviewed form and expected output in `.evidence/DEPLOY-2-plan.md`)
and on 2026-12-12 (DEPLOY-3), with the backup moved before the stop
(steps 5–6) after DEPLOY-3 found the receipts step fails on a stopped api.
`<NEW>` is the reviewed commit, never a moving `origin/main`; `<OLD>` is the
running one (`tail -1 ~/deployed-tags.log`). The `deploy` user has no usable
sudo, so the backup runs the script directly (the same script the
`qrpark-backup` service runs, with its defaults).

**Update.** Steps 1–4 run while the old release is serving.

1. Pre-checks: `/health` OK; `df -h /` has room; the `<OLD>` images are
   present (`docker image ls qrpark-api`, `qrpark-portal`) for a rollback.
2. Build the new images from a clean copy of the commit:
   ```bash
   cd /opt/qrpark && git fetch origin
   rm -rf /tmp/qrpark-<NEW> && mkdir /tmp/qrpark-<NEW> && git archive <NEW> | tar -x -C /tmp/qrpark-<NEW>
   docker build -t qrpark-api:<NEW> /tmp/qrpark-<NEW>/backend
   docker build -t qrpark-portal:<NEW> /tmp/qrpark-<NEW>/admin
   ```
3. Dry-run the migrations **on a copy** with the new image:
   ```bash
   docker compose -f compose.prod.yml exec -T postgres sh -c 'dropdb -U qrpark --if-exists qrpark_dryrun && createdb -U qrpark qrpark_dryrun && pg_dump -U qrpark -d qrpark -Fc | pg_restore -U qrpark -d qrpark_dryrun --no-owner'
   QRPARK_TAG=<NEW> docker compose -f compose.prod.yml run --rm --no-deps --entrypoint sh migrate -c 'DATABASE_URL="${DATABASE_URL%/qrpark}/qrpark_dryrun" exec npx --no-install prisma migrate deploy'
   docker compose -f compose.prod.yml exec -T postgres dropdb -U qrpark qrpark_dryrun
   ```
   Stop if it fails: nothing live has changed.
4. Add any new `.env` names the release needs (hidden prompt for secrets).
   Check the Paystack key **before any downtime**: from TERM-1 on, the api
   starts only with an empty `PAYSTACK_SECRET_KEY` or an `sk_test_` one. Both
   lines print a count or yes/no, never the value:
   ```bash
   grep -c '^PAYSTACK_SECRET_KEY=' .env; grep -cE '^PAYSTACK_SECRET_KEY=sk_test_[^[:space:]]+$' .env
   docker compose -f compose.prod.yml exec -T api node -e 'console.log(/^sk_test_\S+$/.test((process.env.PAYSTACK_SECRET_KEY || "").trim()) ? "yes" : "no")'
   ```
   Go on only if it prints `1`, `1` and `yes`. Otherwise stop: the new api
   would not start (or card payments are not configured).
5. At a quiet moment, still serving: check no payment is PENDING (else wait),
   then back up **before** the checkout, with the **running release's**
   script, run directly. The api must be **running**: `backup.sh` takes the
   receipts archive with `docker exec qrpark-api-1 tar`, which fails on a
   stopped container ("qrpark backup failed: receipts archive", exit 1; the
   dump itself is kept, but it has no receipts archive, so `restore-check.sh`
   then fails too). Found in DEPLOY-3 (2026-12-12), when this list said "stop,
   then back up".
   ```bash
   docker compose -f compose.prod.yml exec -T postgres psql -U qrpark -d qrpark -Atc "SELECT count(*) FROM payment WHERE status = 'PENDING'"
   /opt/qrpark/deploy/backup.sh && ls -t /var/backups/qrpark/qrpark-*.dump | head -1 | tee ~/predeploy-dump.txt
   /opt/qrpark/deploy/restore-check.sh "$(cat ~/predeploy-dump.txt)"
   ```
   A `DIFFERENT` line here only means something was written after the dump:
   back up again at a quieter moment. Copy the dump and its receipts archive
   off the server (§11) before going on.
6. **Downtime starts.** Stop the api and portal, then prove nothing was
   written since the dump: the same restore check must now say every row
   count matches, and no payment is PENDING. Otherwise start them again
   (`up -d api portal`) and go back to step 5.
   ```bash
   docker compose -f compose.prod.yml stop api portal
   /opt/qrpark/deploy/restore-check.sh "$(cat ~/predeploy-dump.txt)"
   docker compose -f compose.prod.yml exec -T postgres psql -U qrpark -d qrpark -Atc "SELECT count(*) FROM payment WHERE status = 'PENDING'"
   ```
   Not at 02:30 Lagos time: the `qrpark-backup` timer would run with the api
   stopped and fail the same way.
7. Check out and migrate:
   ```bash
   git checkout --detach <NEW> && git rev-parse --short HEAD
   sed -i 's/^QRPARK_TAG=.*/QRPARK_TAG=<NEW>/' .env
   docker compose -f compose.prod.yml config --quiet && echo config ok
   docker compose -f compose.prod.yml up --no-deps --exit-code-from migrate migrate; echo "exit=$?"
   ```
   `exit=0` or roll back.
8. Start the api, then the portal, then the rest:
   ```bash
   docker compose -f compose.prod.yml up -d api && sleep 30 && docker compose -f compose.prod.yml ps api      # (healthy): downtime ends
   docker compose -f compose.prod.yml up -d portal && sleep 30 && docker compose -f compose.prod.yml ps portal
   docker compose -f compose.prod.yml up -d
   echo "$(date -u +%FT%TZ) <NEW>" >> ~/deployed-tags.log
   ```
9. Smoke test (the release's plan).
10. A new backup with the **new** script, and the restore check again; then
    `rm -rf /tmp/qrpark-<NEW>`:
    ```bash
    /opt/qrpark/deploy/backup.sh && /opt/qrpark/deploy/restore-check.sh
    ```

**Roll back** (the `<OLD>` images are still on the server):

- **Code only**, when the release's plan says its migrations are additive and
  the old code runs on them (rehearsed for that release), and after the
  plan's warnings are handled:
  ```bash
  git checkout --detach <OLD>
  sed -i 's/^QRPARK_TAG=.*/QRPARK_TAG=<OLD>/' .env
  docker compose -f compose.prod.yml up -d api portal
  echo "$(date -u +%FT%TZ) <OLD> (rollback)" >> ~/deployed-tags.log
  ```
  Always both, never one alone. `up -d api portal` also runs the `migrate`
  service of `<OLD>` first, because the api depends on it. Its migration folder
  lacks the new ones, and that is harmless: it says "No pending migrations to
  apply." and changes nothing. After a migration that FAILED it refuses to run,
  and the api does not start: use the full restore.
- **Full restore**, otherwise: put the old APKs back on the devices if the
  release changed them; stop the api and portal; keep the abandoned database
  (`pg_dump` to `failed-deploy-<NEW>-<stamp>.dump`); drop and recreate
  `qrpark`; `pg_restore` the dump named in `~/predeploy-dump.txt` (and its
  receipts archive, §11); check out `<OLD>` and set `QRPARK_TAG`; `up -d api
  portal`; `restore-check.sh <that dump>`. Data written after the dump is lost
  from the live database (it stays in the failed-deploy dump).

**PASS-4 (0014), code-only rollback to eec437d: rehearsed 2026-12-15** on a
copy holding a PASS_REMINDER row: the old code opens the pass detail (its
email list picks rows by kind, so it ignores reminders) and sends none.
After a rollback no reminders go out until the roll forward; the next run
then catches every pass still in its window.

**PASS-2c (0013), code-only rollback to cefa0eb: rehearsed 2026-12-14** on the
DEPLOY-2 rehearsal data. The old code reads every PASS-2c row (desk links,
stopped checkouts, Paystack pass payments, the test email, the new audit
rows), and tickets, booth cash, exits, pass cash and the finance page work.
What the old code does not do while it runs:
- It never checks a Paystack pass payment. A desk checkout paid during the
  rollback stays PENDING, and the period stays UNPAID (cash for it is refused
  while it is pending).
- A Paystack webhook for such a payment gets HTTP 500. The database refuses
  the old code's webhook settle (0013: a Paystack pass payment is confirmed
  only with the mark the new code writes from Paystack's verify answer).
  Paystack retries the webhook. After the roll forward, the new code's checks
  (8 hours) settle it from the verify answer.
- The portal has no Pay now, no Stop this checkout, no Test email, and the
  audit filter for the four new actions answers 400.

So: before a code-only rollback, tell the admins not to take desk payments
until the roll forward. Roll forward within 8 hours of the last Paystack pass
checkout. If a payment is older than that, use Check payment now on its pass
page.

Migrations only go forward. Remove old images now and then with
`docker image prune`, never the `<OLD>` ones before the next release is
settled.

## 13. Logs — *not run yet*

Every service's Docker log is capped (compose.prod.yml, `x-logging`): the
`json-file` driver keeps at most **3 files of 10 MB** per container, the
oldest dropped first, so logs can never fill the disk. Read back on the local
rehearsal with `docker inspect`; on the droplet:
`docker inspect -f '{{.Name}} {{json .HostConfig.LogConfig}}' $(docker ps -aq)`.

```bash
docker compose -f compose.prod.yml logs --tail 200 api
docker compose -f compose.prod.yml logs --tail 200 portal
docker compose -f compose.prod.yml logs --tail 100 caddy
journalctl -u qrpark-backup --since today
```

What the logs never contain (tested in the backend suite): ticket tokens,
scanned text, passwords, Paystack keys, checkout links, access codes,
authorization codes, Paystack payloads, query text. Caddy writes no access log.
Before sharing a log, still read it: it names usernames and ticket numbers.

A sign-in blocked for an account (Hardening H1):
`docker compose -f compose.prod.yml exec api node dist/unthrottle.js <username>`.

## 14. Uptime check — *not run yet*

A free external monitor (for example UptimeRobot): an HTTPS keyword monitor on
`https://qrpark-api.gsds.com.ng/health`, keyword `"status":"ok"`, every 5
minutes, alerts by e-mail. `/health` is public on purpose and says only whether
the database and Redis are up.

## 15. A ticket from an earlier day (for Sprint 6b's EXPIRED case)

The API never takes a time, so the only way to have a ticket from an earlier
day is raw SQL on the **test** site. This makes one, issued 24 hours ago (its
`valid_until` is set by the database trigger to the end of THAT Lagos day), and
shows its ticket number and token once, for the tester:

```bash
docker compose -f compose.prod.yml exec -T postgres psql -U qrpark -d qrpark <<'SQL'
INSERT INTO ticket (id, site_id, idempotency_key, token, ticket_number, operator_id, gate_id, device_ref,
                    category_id, category_code, category_name, fee_kobo, issued_at, updated_at)
SELECT gen_random_uuid(), s.id, 'sql-earlier-day-' || gen_random_uuid(),
       rtrim(translate(encode(decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'), 'base64'), '+/', '-_'), '='),
       'XPRD-TST3', u.id, u.gate_id, 'sql-6b', c.id, c.code, c.name, c.price_kobo,
       now() - interval '1 day', now()
  FROM site s
  JOIN app_user u ON u.site_id = s.id AND u.username = 'entry-1'
  JOIN vehicle_category c ON c.site_id = s.id AND c.code = 'CAR'
 WHERE s.code = 'garki-test'
RETURNING ticket_number, token, issued_at, valid_until;
SQL
```

Make a QR code of the token on the tester's laptop (any offline QR tool), or
type the token into the app's scan field. The booth must refuse to take
payment and the exit must answer **EXPIRED**. Change `XPRD-TST3` for each
further ticket (four letters or digits, a dash, four more; no I, L, O, 0, 1).

---

## Proved locally (rehearsal of compose.prod.yml), and what waits for the server

Proved on a local rehearsal (`deploy/compose.local-proof.yml`: local
certificates from Caddy, ports 8080/8443, fixed test client addresses):
both images build, run as a non-root user, contain no `.env` or key;
`migrate` applies all migrations before the api starts; every service is
healthy and only Caddy publishes ports; `/health` answers through Caddy with
the certificate verified; the portal reaches the api through Caddy over
https, trusting the local root properly; the T13 throttle keys on the real
client address through both the api and the portal, a forged
`X-Forwarded-For` changes nothing; seeding in the `seed` service prints no
password; the backup and the restore check; the `valid_until` proof; the
earlier-day ticket SQL above.

Waits for the server: steps 1 to 14 as written (droplet set-up, SSH, ufw,
unattended upgrades, Docker, deploy key, `.env`, GoDaddy DNS, Let's Encrypt
certificates, the systemd timer, the uptime monitor, the Paystack webhook).
