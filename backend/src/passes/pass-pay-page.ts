/**
 * PASS-2: the public pay page, served by the api itself at /pay (with
 * /pay.js and /pay.css): no third-party script, font, style or image, so
 * nothing else can read the token. Written new.
 *
 * The token is in the address's "#" fragment, which the browser never sends.
 * The script reads it, removes it from the address bar at once, and sends it
 * only in the body of a POST to this same origin. Data from the server is
 * put on the page as text (textContent), never as HTML.
 */

export const PAY_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
  "form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

export const PAY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>Parking pass payment</title>
<link rel="stylesheet" href="/pay.css">
</head>
<body>
<main id="main">
<p id="brand" class="brand"></p>
<h1 id="title">Parking pass payment</h1>
<div id="details" hidden>
<p id="who"></p>
<dl>
<dt>Vehicle</dt><dd id="plate"></dd>
<dt>Type</dt><dd id="vehicle"></dd>
<dt>Category</dt><dd id="category"></dd>
<dt>Period</dt><dd id="period"></dd>
<dt>Amount</dt><dd id="amount" class="amount"></dd>
</dl>
<button id="pay" type="button"></button>
</div>
<p id="message" role="status">Loading…</p>
<noscript><p>This page needs JavaScript to show your payment.</p></noscript>
</main>
<script src="/pay.js"></script>
</body>
</html>
`;

export const PAY_CSS = `
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f5f1;color:#1d1d1b}
main{max-width:28rem;margin:0 auto;padding:1.5rem 1.25rem}
.brand{font-size:.85rem;text-transform:uppercase;letter-spacing:.06em;color:#5d5d57;margin:0 0 .5rem}
h1{font-size:1.4rem;margin:0 0 1rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:.4rem 1rem;margin:1rem 0 1.5rem}
dt{color:#5d5d57}dd{margin:0;font-weight:600}
.amount{font-size:1.2rem}
button{width:100%;padding:.9rem;font-size:1.05rem;font-weight:600;border:0;border-radius:.5rem;background:#1d1d1b;color:#fff}
button:disabled{opacity:.6}
#message{margin-top:1rem}
`;

export const PAY_JS = `(function () {
  'use strict';
  var token = location.hash.length > 1 ? location.hash.slice(1) : '';
  // The token leaves the address bar (and the history entry) at once.
  try { history.replaceState(null, '', location.pathname); } catch (e) {}

  var TEXT = {
    INVALID: 'This link is not valid. Ask the market office for a new one.',
    EXPIRED: 'This link has expired. Ask the market office for a new one.',
    PAID: 'This pass period is paid. Thank you.',
    WAIT: 'A payment is still being confirmed. Try again in a few minutes.',
    UNAVAILABLE: 'Payment cannot be started right now. Try again in a few minutes.',
    BUSY: 'Too many tries. Wait a few minutes, then try again.',
    NO_TOKEN: 'Open the payment link from your email again.'
  };
  function el(id) { return document.getElementById(id); }
  function say(text) { el('message').textContent = text; }
  function naira(kobo) {
    var whole = String(Math.floor(kobo / 100)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
    var rest = kobo % 100;
    return '\\u20a6' + whole + (rest ? '.' + (rest < 10 ? '0' : '') + rest : '');
  }
  function post(path) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token }),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer'
    }).then(function (res) {
      if (res.status === 429) return { state: 'BUSY' };
      if (!res.ok) return { state: 'UNAVAILABLE' };
      return res.json();
    }, function () { return { state: 'UNAVAILABLE' }; });
  }

  if (!token) { say(TEXT.NO_TOKEN); return; }

  post('/pass-pay/view').then(function (v) {
    if (v.state !== 'LIVE') { say(TEXT[v.state] || TEXT.UNAVAILABLE); return; }
    if (v.brandLine) el('brand').textContent = v.brandLine;
    el('who').textContent = 'Parking pass for ' + v.firstName + (v.surnameInitial ? ' ' + v.surnameInitial + '.' : '.');
    el('plate').textContent = v.plateMasked;
    el('vehicle').textContent = v.vehicleType;
    el('category').textContent = v.customerCategory;
    el('period').textContent = v.months + ' month' + (v.months === 1 ? '' : 's') +
      ', starting the day your payment is confirmed (or the day after your current pass ends)';
    el('amount').textContent = naira(v.amountKobo);
    var button = el('pay');
    button.textContent = 'Pay ' + naira(v.amountKobo) + ' with card or bank transfer';
    el('details').hidden = false;
    say('');
    button.addEventListener('click', function () {
      button.disabled = true;
      say('Opening the payment page…');
      post('/pass-pay/checkout').then(function (c) {
        if (c.state === 'CHECKOUT' && typeof c.checkoutUrl === 'string' && c.checkoutUrl.indexOf('https://') === 0) {
          location.assign(c.checkoutUrl);
          return;
        }
        say(TEXT[c.state] || TEXT.UNAVAILABLE);
        if (c.state === 'WAIT' || c.state === 'UNAVAILABLE' || c.state === 'BUSY') button.disabled = false;
      });
    });
  });
})();
`;

/** Monnify's return page for a pass payment. */
export const PASS_RETURN_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Parking pass</title></head><body style="font-family:sans-serif;padding:24px">' +
  '<h1 style="font-size:20px">Thank you</h1><p>Your payment is being confirmed. Collect your sticker at the market office.</p>' +
  '</body></html>';
