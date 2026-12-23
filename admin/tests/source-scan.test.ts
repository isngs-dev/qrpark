import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Sprint 5b source rules, like the Android app's source scan: the portal's own
 * code is read and the rules are checked as text, so a change that breaks one
 * fails here before it reaches a screen.
 */

const ROOT = join(import.meta.dirname, '..');
const SOURCES = ['app', 'lib', 'middleware.ts', 'next.config.mjs'];

function files(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) {
      for (const entry of readdirSync(p)) walk(join(p, entry));
    } else if (/\.(ts|tsx|mjs|js)$/.test(p)) {
      out.push({ path: relative(ROOT, p).replaceAll('\\', '/'), text: readFileSync(p, 'utf8') });
    }
  };
  for (const s of SOURCES) walk(join(ROOT, s));
  return out;
}

const all = files();
const lines = all.flatMap((f) => f.text.split('\n').map((line, i) => ({ path: f.path, n: i + 1, line })));
const where = (hits: typeof lines) => hits.map((h) => `${h.path}:${h.n}  ${h.line.trim()}`).join('\n');

test('the scan sees the portal: login, session, api, middleware, every page', () => {
  const paths = all.map((f) => f.path);
  for (const p of ['lib/session.ts', 'lib/api.ts', 'lib/auth-actions.ts', 'middleware.ts', 'app/login/login-form.tsx']) {
    assert.ok(paths.includes(p), `${p} scanned`);
  }
  assert.ok(paths.length >= 20, `${paths.length} files`);
});

test('no console logging anywhere (so never a token, a cookie, a request body or a password)', () => {
  const hits = lines.filter((l) => /\bconsole\s*\.\s*\w+/.test(l.line));
  assert.equal(hits.length, 0, where(hits));
});

test('the backend address is server-only: no NEXT_PUBLIC_ anywhere; QRPARK_API_URL read in one file', () => {
  const pub = lines.filter((l) => /NEXT_PUBLIC_/.test(l.line));
  assert.equal(pub.length, 0, where(pub));
  const reads = lines.filter((l) => /process\.env\.QRPARK_API_URL/.test(l.line));
  assert.deepEqual([...new Set(reads.map((r) => r.path))], ['lib/backend-url.mjs'], where(reads));
});

test('T13: the client-address secret is read in one server-only file, and the address comes from the rightmost entry', () => {
  const reads = lines.filter((l) => /QRPARK_CLIENT_ADDRESS_SECRET/.test(l.line) && /process\.env/.test(l.line));
  assert.deepEqual([...new Set(reads.map((r) => r.path))], ['lib/client-address.ts'], where(reads));
  for (const f of all.filter((x) => /^'use client';/.test(x.text))) {
    assert.doesNotMatch(f.text, /client-address/, `${f.path}: a browser component imports the signing code`);
  }
  const signIn = all.find((f) => f.path === 'lib/auth-actions.ts');
  assert.ok(signIn);
  assert.match(signIn.text, /browserAddress\(\s*\(await headers\(\)\)\.get\('x-forwarded-for'\)\s*\)/, 'the sign-in action reads X-Forwarded-For through browserAddress');
});

test('no script touches cookies, and browser storage holds only the theme and sidebar choice', () => {
  const cookie = lines.filter((l) => /document\.cookie/.test(l.line));
  assert.equal(cookie.length, 0, where(cookie));
  const storage = lines.filter((l) => /(localStorage|sessionStorage)\s*\.\s*(setItem|getItem)/.test(l.line));
  const bad = storage.filter((l) => !/(SIDEBAR_KEY|THEME_KEY|'qrpark-theme')/.test(l.line) || /sessionStorage/.test(l.line));
  assert.equal(bad.length, 0, where(bad));
});

test('a password never goes into a URL, a message or a template; every password field is type="password"', () => {
  const inUrl = lines.filter((l) => /password/i.test(l.line) && /(redirect\(|href=|searchParams|URLSearchParams|router\.push|\?password)/.test(l.line));
  assert.equal(inUrl.length, 0, where(inUrl));
  const inTemplate = lines.filter((l) => /\$\{[^}]*\b(password|newPassword)\b[^}]*\}/.test(l.line));
  assert.equal(inTemplate.length, 0, where(inTemplate));
  let fields = 0;
  for (const f of all) {
    for (const m of f.text.matchAll(/name="password"/g)) {
      // The <input ... /> element around this name, and nothing beyond it.
      const start = f.text.lastIndexOf('<input', m.index);
      const end = f.text.indexOf('/>', m.index);
      const element = f.text.slice(start, end);
      const at = `${f.path}:${f.text.slice(0, m.index).split('\n').length}`;
      assert.ok(start >= 0 && end > m.index, `${at} not inside an <input />`);
      assert.match(element, /type="password"/, `${at} password field without type="password"`);
      assert.doesNotMatch(element, /defaultValue|value=/, `${at} password field must start empty`);
      fields++;
    }
  }
  assert.ok(fields >= 3, `${fields} password fields checked (sign-in, new account, reset)`);
});

test('nothing changes state through a GET: GET forms (report filters) never call a Server Action, and every write goes through one', () => {
  let getForms = 0;
  for (const f of all) {
    for (const m of f.text.matchAll(/<form\b[^>]*>/g)) {
      if (!/method="get"/.test(m[0])) continue;
      getForms++;
      assert.doesNotMatch(m[0], /action=\{/, `${f.path}: a GET form calls a Server Action`);
      assert.doesNotMatch(f.text, /^'use server';/, `${f.path}: a GET form in a Server Action module`);
    }
  }
  assert.ok(getForms >= 4, `${getForms} report filter forms`);
  // Sprint 5c: route handlers are read-only downloads exporting GET only: the CSV (5c) a pass's receipt image (PASS-1), and test or live for the LIVE bar (TERM-1).
  const routeHandlers = all.filter((f) => /\/route\.(ts|js)$/.test(f.path));
  assert.deepEqual(routeHandlers.map((f) => f.path).sort(), ['app/csv/[report]/route.ts', 'app/receipts/[passId]/route.ts', 'app/terminal-mode/route.ts']);
  for (const handler of routeHandlers) {
    const exported = [...handler.text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(exported.filter((n) => n !== 'dynamic'), ['GET'], `${handler.path} exports ${exported.join(', ')}`);
  }
  const writes = lines.filter((l) => /method:\s*'(POST|PATCH|DELETE)'/.test(l.line));
  const outside = writes.filter((l) => !/^lib\/(\w|-)+-actions\.ts$|^lib\/api\.ts$|^middleware\.ts$/.test(l.path));
  assert.equal(outside.length, 0, where(outside));
  for (const f of all.filter((x) => /-actions\.ts$/.test(x.path))) {
    assert.match(f.text, /^'use server';/, `${f.path} is a Server Action module`);
  }
});

test('no day from the portal\'s own clock, and every time is formatted in Africa/Lagos', () => {
  // One exception (T13): the signed client-address header carries the signing time, which the
  // backend checks against its own clock. It is never shown and never used as a day.
  const clock = lines.filter((l) => /Date\.now\(|new Date\(\s*\)/.test(l.line));
  const allowed = clock.filter((l) => l.path === 'lib/client-address.ts' && /signClientAddress\(/.test(l.line));
  assert.equal(allowed.length <= 1, true, where(allowed));
  assert.equal(clock.length - allowed.length, 0, where(clock.filter((l) => !allowed.includes(l))));
  for (const f of all) {
    for (const m of f.text.matchAll(/Intl\.DateTimeFormat\(([\s\S]*?)\}\)/g)) {
      assert.match(m[1], /timeZone:\s*'Africa\/Lagos'/, `${f.path}: a date format without Africa/Lagos`);
    }
  }
  const locale = lines.filter((l) => /toLocale(Date|Time)?String\(/.test(l.line));
  assert.equal(locale.length, 0, where(locale));
});

/**
 * UI-1: the one exception to the rule below, and only this file: the Finance
 * charts' axis scale marks (rounded "nice" numbers, never a figure). It may
 * import nothing, and only charts.tsx may import it.
 */
const SCALE_MARKS = 'app/(portal)/charts.scale.ts';

test('no money is computed in the portal: no arithmetic on an amount in kobo', () => {
  const sums = lines.filter((l) => l.path !== SCALE_MARKS && !/^\s*(\*|\/\/)/.test(l.line) && /(\b\w*[kK]obo\b(\)|\])?\s*[-+*/%]\s*[\w(]|[\w)]\s*[-+*/%]\s*\w*\.\w*[kK]obo\b|reduce\([^)]*[kK]obo)/.test(l.line));
  assert.equal(sums.length, 0, where(sums));
});

test('UI-1: the scale-marks exception is that one file: it imports nothing, formats no figure, and only charts.tsx uses it', () => {
  const scale = all.find((f) => f.path === SCALE_MARKS);
  assert.ok(scale, SCALE_MARKS);
  assert.doesNotMatch(scale.text, /^\s*import\b/m, 'the scale marks import nothing');
  assert.doesNotMatch(scale.text, /\bnaira\(/, 'the scale marks never format a figure with naira()');
  const users = all.filter((f) => /charts\.scale/.test(f.text) && f.path !== SCALE_MARKS).map((f) => f.path);
  assert.deepEqual(users, ['app/(portal)/charts.tsx']);
  // Nowhere else is excused: the same scan, with the exception, still finds every other line.
  assert.ok(lines.some((l) => l.path === SCALE_MARKS && /kobo\s*\/\s*100/.test(l.line)), 'the exception is needed (and used) there');
});

test('UI-1: every naira shown is a backend figure as it came (never an expression), and shares and bar lengths are display only', () => {
  const calls = lines.filter((l) => !/^\s*(\*|\/\/)/.test(l.line) && /\bnaira\(/.test(l.line) && !/function naira\(/.test(l.line));
  assert.ok(calls.length >= 15, `${calls.length} naira() calls`);
  for (const c of calls) {
    for (const m of c.line.matchAll(/\bnaira\(([^)]*)\)/g)) {
      assert.match(m[1], /^[\w.]+$/, `${c.path}:${c.n}  naira(${m[1]}) is not a plain figure`);
    }
  }
  const shares = all.find((f) => f.path === 'lib/shares.ts');
  assert.ok(shares, 'lib/shares.ts');
  assert.doesNotMatch(shares.text, /\bnaira\(|import[^;]*naira|₦/, 'lib/shares.ts formats no money');
  // Shares and bar lengths are worked out there and nowhere else.
  const elsewhere = lines.filter((l) => l.path !== 'lib/shares.ts' && /\b(sum|total|max)\w*\s*\)\s*\*\s*100\b|\*\s*100\s*\/|\/\s*\w+\.total\.\w+/.test(l.line));
  assert.equal(elsewhere.length, 0, where(elsewhere));
});

const REPORT_PAGES = ['app/(portal)/page.tsx', 'app/(portal)/transactions/page.tsx', 'app/(portal)/transactions/[id]/page.tsx', 'app/(portal)/incomplete/page.tsx', 'app/(portal)/finance/page.tsx', 'app/(portal)/audit/page.tsx'];

test('every report page shows its range, "Lagos time" and that nothing here can change a payment', () => {
  const frame = all.find((f) => f.path === 'app/(portal)/report-frame.tsx');
  assert.ok(frame, 'the shared report frame');
  assert.match(frame.text, /· all times are Lagos time/, "the rendered line, not a comment");
  assert.match(frame.text, /Nothing here can change a payment/);
  // H4, updated by H5: the limits next to every Download CSV link (the note right after the link, in the frame every report uses).
  assert.match(frame.text, /Download CSV\s*<\/a>\s*\{' '\}\s*<span[^>]*>\(at most 92 days and 1,048,575 rows, the most Excel opens\)<\/span>/);
  assert.doesNotMatch(frame.text, /31 days|50,000/);
  for (const p of REPORT_PAGES) {
    const f = all.find((x) => x.path === p);
    assert.ok(f, `${p} exists`);
    assert.match(f.text, /<ReportFrame\b/, `${p} uses the report frame`);
  }
});

test('the plain explanations are on the pages', () => {
  const text = (p: string) => all.find((x) => x.path === p)?.text ?? '';
  assert.match(text('app/(portal)/finance/page.tsx'), /a payment counts on the Lagos day it was recorded as paid/i);
  assert.match(text('app/(portal)/incomplete/page.tsx'), /in progress = today's tickets, never validated = earlier days/i);
  for (const p of ['app/(portal)/finance/page.tsx', 'app/(portal)/page.tsx']) {
    assert.match(text(p), /not revenue/i, `${p} says DUPLICATE and cancelled are not revenue`);
  }
});

test('nothing secret has a field to land in: no token, checkout URL, access code, authorization code or Paystack payload in the report shapes or pages', () => {
  const scope = all.filter((f) => f.path === 'lib/reports-types.ts' || f.path === 'lib/reports.ts' || REPORT_PAGES.includes(f.path));
  assert.ok(scope.length >= 8);
  for (const f of scope) {
    const hit = /\b(token|ticketToken|authorizationUrl|authorization_url|accessCode|access_code|authorizationCode|authorization_code|paystackEvent|paystack_event)\b/i.exec(f.text);
    assert.equal(hit, null, `${f.path}: ${hit?.[0]}`);
  }
});

test('the security headers are set for every route', async () => {
  // H3: next.config.mjs exports a function of Next's phase; the headers are the same in every phase.
  const load = (await import('../next.config.mjs')).default as (phase: string) => { headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> };
  const config = load('phase-production-build');
  const rules = await config.headers();
  const every = rules.find((r) => r.source === '/:path*');
  assert.ok(every, 'a rule for every path');
  const h = Object.fromEntries(every.headers.map((x) => [x.key.toLowerCase(), x.value]));
  assert.match(h['content-security-policy'] ?? '', /frame-ancestors 'none'/);
  assert.equal(h['x-content-type-options'], 'nosniff');
  assert.equal(h['referrer-policy'], 'no-referrer');
  assert.equal(h['x-frame-options'], 'DENY');
  // PASS-1: a receipt image runs and loads nothing; this rule comes after the general one, so it wins.
  const receipts = rules.findIndex((r) => r.source === '/receipts/:path*');
  assert.ok(receipts > rules.indexOf(every), 'the receipts rule is after the general rule');
  const csp = rules[receipts].headers.find((x) => x.key === 'Content-Security-Policy')?.value ?? '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /\bsandbox\b/);
  assert.match(csp, /frame-ancestors 'none'/);
});

// ----------------------------------------------------------------- PASS-1

const STICKER = 'app/(portal)/passes/[id]/sticker/sticker-printer.tsx';
const PASS_FILES = all.filter((f) => /^app\/\(portal\)\/passes\/|^lib\/(passes|qr|receipt-route)/.test(f.path));

test('PASS-1: the QR is drawn in the page by the bundled library, never by an outside service or an image request', () => {
  const importers = all.filter((f) => /from 'qrcode-generator'/.test(f.text)).map((f) => f.path);
  assert.deepEqual(importers, ['lib/qr.ts'], 'only lib/qr.ts imports the QR library');
  const drawers = all.filter((f) => /\bqrDrawing\(/.test(f.text) && f.path !== 'lib/qr.ts').map((f) => f.path);
  // PASS-2c: the desk panel draws the pay link's QR in the page, with the same library (tests/pass-desk.test.ts P1, P3).
  assert.deepEqual(drawers, ['app/(portal)/passes/[id]/desk-pay.tsx', STICKER], 'only the sticker printer and the desk panel draw a QR');
  // No QR service, no image or data URL made from the code: the token never leaves the page in a request.
  const services = lines.filter((l) => /(qrserver|chart\.googleapis|quickchart|goqr|qr-code-generator|api\.qr|createDataURL|createImgTag|toDataURL)/i.test(l.line));
  assert.equal(services.length, 0, where(services));
  const sticker = all.find((f) => f.path === STICKER);
  assert.ok(sticker, STICKER);
  assert.match(sticker.text, /<svg[\s\S]*?<path d=\{qr\.path\}/, 'the QR is an inline SVG path');
  const outside = lines.filter((l) => l.path === STICKER && /https?:\/\//.test(l.line));
  assert.equal(outside.length, 0, where(outside));
  const images = [...sticker.text.matchAll(/<img\b[^>]*src=([^\s>]+)/g)].map((m) => m[1]);
  assert.deepEqual(images, ['"/gsd-logo.png"', '"/aic-logo.png"'], 'the only images are the two same-origin logos');
});

test('PASS-1: a QR token is never in a URL, a cookie, browser storage or a log', () => {
  const urlish = /(href=|redirect\(|router\.(push|replace)|searchParams|URLSearchParams|location\.|window\.open|fetch\(|\?token|&token)/;
  const hits = PASS_FILES.flatMap((f) => f.text.split('\n').map((line, i) => ({ path: f.path, n: i + 1, line })))
    .filter((l) => /\btoken\b/i.test(l.line) && urlish.test(l.line));
  assert.equal(hits.length, 0, where(hits));
  for (const f of PASS_FILES) {
    assert.doesNotMatch(f.text, /localStorage|sessionStorage|document\.cookie|IndexedDB|console\./, f.path);
  }
  // The sticker arrives through a Server Action (POST), never a page or a GET.
  const actions = all.find((f) => f.path === 'lib/passes-actions.ts');
  assert.ok(actions);
  assert.match(actions.text, /^'use server';/);
  assert.match(actions.text, /api<Sticker>\(`\/admin\/passes\/\$\{passId\}\/sticker`, \{ method: 'POST' \}\)/);
  const pages = all.filter((f) => /^app\/\(portal\)\/passes\/.*page\.tsx$/.test(f.path));
  assert.ok(pages.length >= 4, `${pages.length} pass pages`);
  // The code only: a comment may explain where the token is (and is not).
  const code = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const f of pages) assert.doesNotMatch(code(f.text), /\/sticker`,\s*\{|printSticker|token/i, `${f.path} must not fetch or hold a token`);
});

test('PASS-1: the sticker page drops the token after printing, on Close, and holds it nowhere but its state', () => {
  const sticker = all.find((f) => f.path === STICKER);
  assert.ok(sticker);
  assert.match(sticker.text, /addEventListener\('afterprint', drop\)/, 'the token is dropped when the print dialog closes');
  assert.match(sticker.text, /const drop = \(\) => \{[\s\S]*?setSticker\(null\);[\s\S]*?\};/, 'drop clears the sticker');
  assert.match(sticker.text, /Close without printing/);
  assert.equal([...sticker.text.matchAll(/setSticker\(null\)/g)].length, 2, 'cleared after print and on Close');
  assert.doesNotMatch(sticker.text, /useRef|useMemo|useContext|createContext|window\.\w+\s*=/, 'no second place for the token');
});
