import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * DEPLOY-4 (found while planning: MAIL_TEST_ALLOW was read by the backend but never passed to
 * the api in compose.prod.yml, so setting it in .env did nothing). A source check: every
 * environment name the backend reads for mail, pass links and the card gateways must be passed
 * to the api service in compose.prod.yml, from .env and nothing else (`NAME: ${NAME}` or
 * `NAME: ${NAME:-default}`), never written there as a value.
 */

const ROOT = join(__dirname, '..', '..');
const SRC = join(__dirname, '..', 'src');

/** The names this test is about; anything the backend reads that starts with one is included. */
const FAMILY = /^(PAYSTACK_|MONNIFY_|PAYMENT_PROVIDER$|MAIL_|SENDGRID_|PASS_PAY_URL$|API_HOST$)/;

/** Known today, so that a scan that finds nothing still fails. */
const EXPECTED = [
  'API_HOST',
  'MAIL_DELIVERY',
  'MAIL_FROM_ADDRESS',
  'MAIL_TEST_ALLOW',
  'MONNIFY_API_KEY',
  'MONNIFY_CONTRACT_CODE',
  'MONNIFY_REDIRECT_URL',
  'MONNIFY_SECRET_KEY',
  'MONNIFY_WEBHOOK_IPS',
  'PASS_PAY_URL',
  'PAYMENT_PROVIDER',
  'PAYSTACK_SECRET_KEY',
  'PAYSTACK_TERMINAL_KEY',
  'PAYSTACK_TERMINAL_MODE',
  'SENDGRID_API_KEY',
  'SENDGRID_EVENT_PUBLIC_KEY',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'test-support' ? [] : sourceFiles(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Every env name the backend source reads: env.NAME, env?.NAME, env['NAME'], and quoted names in lists. */
function namesRead(): Set<string> {
  const names = new Set<string>();
  for (const file of sourceFiles(SRC)) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(/env\??\.([A-Z][A-Z0-9_]+)/g)) names.add(m[1]);
    for (const m of code.matchAll(/env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g)) names.add(m[1]);
    // A list of names then read as env[name]: ['A', 'B'].filter((name) => !env[name]...).
    for (const m of code.matchAll(/\[((?:\s*['"][A-Z][A-Z0-9_]+['"]\s*,?)+)\][^;]{0,120}?env\[/g)) {
      for (const n of m[1].matchAll(/['"]([A-Z][A-Z0-9_]+)['"]/g)) names.add(n[1]);
    }
  }
  return new Set([...names].filter((n) => FAMILY.test(n)));
}

/** The api service's `environment:` block of compose.prod.yml: name -> the text after the colon. */
function apiEnvironment(): Map<string, string> {
  const lines = readFileSync(join(ROOT, 'compose.prod.yml'), 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^ {2}api:\s*$/.test(l));
  assert.ok(start >= 0, 'compose.prod.yml has an api service');
  const end = lines.findIndex((l, i) => i > start && /^ {2}[a-z][\w-]*:\s*$/.test(l));
  const service = lines.slice(start + 1, end < 0 ? undefined : end);
  const envAt = service.findIndex((l) => /^ {4}environment:\s*$/.test(l));
  assert.ok(envAt >= 0, 'the api service has an environment block');
  const env = new Map<string, string>();
  for (const line of service.slice(envAt + 1)) {
    if (/^\s*#/.test(line) || line.trim() === '') continue;
    if (!/^ {6}/.test(line)) break;
    const m = /^ {6}([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(line);
    if (m) env.set(m[1], m[2].trim());
  }
  return env;
}

test('C1 every mail, pass-link and gateway name the backend reads is passed to the api by compose.prod.yml', () => {
  const read = namesRead();
  for (const name of EXPECTED) assert.ok(read.has(name), `the backend still reads ${name} (else update this list)`);
  const env = apiEnvironment();
  const missing = [...read].filter((name) => !env.has(name)).sort();
  assert.deepEqual(missing, [], `compose.prod.yml does not pass these to the api: ${missing.join(', ')}`);
});

test('C2 each is passed from .env only (${NAME} or ${NAME:-default}), never written as a value; MAIL_TEST_ALLOW empty by default', () => {
  const env = apiEnvironment();
  for (const name of namesRead()) {
    const value = env.get(name);
    if (value === undefined) continue; // C1 reports it
    assert.match(value, new RegExp(`^\\$\\{${name}(:-[^}]*|:\\?[^}]*)?\\}$`), `${name} is passed from .env as \${${name}...}`);
  }
  assert.equal(env.get('MAIL_TEST_ALLOW'), '${MAIL_TEST_ALLOW:-}');
});
