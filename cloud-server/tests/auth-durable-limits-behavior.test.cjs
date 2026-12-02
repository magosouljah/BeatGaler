'use strict';

// N4, X139 y orden del 429 en los límites durables de /auth (como `main` 88122fb, real-accounts-signup-limits y
// request-rejections), por HTTP contra server.js real en un proceso hijo. PostgreSQL es un doble que cuenta cada cubeta
// (ámbito y clave) como la tabla auth_rate_limit_buckets; el Cloud confía en un salto de proxy para distinguir direcciones.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findLocalSecretFiles } = require('./helpers/local-secret-files.cjs');

const RESET = '/auth/password/reset/request';

async function childScenario() {
  const { withCloud, account } = require('./helpers/composition-cloud.cjs');
  const counts = {};
  const prepare = () => {
    Object.assign(process.env, {
      BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
      BEATGALER_TRUST_PROXY_HOPS: '1',
      BEATGALER_AUTH_SEND_TARGET_MAX: '3',
      BEATGALER_AUTH_SEND_IP_MAX: '6',
      BEATGALER_AUTH_LOGIN_TARGET_MAX: '4',
    });
    const durable = require('../auth-durable-abuse-controls');
    const original = durable.installDurableAuthAbuseControls;
    const buckets = new Map();
    const pool = {
      async query(sql, params) {
        if (!/INSERT INTO auth_rate_limit_buckets/.test(sql)) return { rows: [] };
        const key = `${params[0]}|${params[1]}`;
        const count = (buckets.get(key) || 0) + 1;
        buckets.set(key, count);
        counts[params[0]] = (counts[params[0]] || 0) + 1;
        return { rows: [{ request_count: count, window_started_at: new Date(), expires_at: new Date(Date.now() + 60000) }] };
      },
    };
    durable.installDurableAuthAbuseControls = (first, options = {}) => original(first, { ...options, pool });
  };
  const out = {};
  await withCloud(async (_app, send) => {
    const shot = async (url, ip, body) => {
      const response = await send('POST', url, { headers: { 'x-beatgaler-client': 'web', 'x-forwarded-for': ip }, body });
      let code = null;
      try { code = JSON.parse(response.data).code ?? null; } catch { /* cuerpo no JSON */ }
      return [response.status, code];
    };
    const snapshot = () => ({ ...counts });

    // N4: un tercero pide resets del email de la dueña desde su dirección hasta agotar su límite.
    out.attacker = [];
    for (let i = 0; i < 5; i++) out.attacker.push(await shot(RESET, '10.0.0.1', { email: account.email }));
    out.owner = await shot(RESET, '10.0.0.2', { email: account.email });

    // Orden: con el límite de la dirección agotado, lo rechazado no gasta los límites compartidos (email y global).
    const before = snapshot();
    out.burst = [];
    for (let i = 0; i < 8; i++) out.burst.push(await shot(RESET, '10.0.0.3', { email: `burst-${i}@example.test` }));
    const after = snapshot();
    out.spent = Object.fromEntries(Object.keys(after).map(scope => [scope, after[scope] - (before[scope] || 0)]));

    // X139: un campo que no es texto no termina el proceso; cuenta por dirección y en una clave común.
    out.invalid = [];
    for (let i = 0; i < 5; i++) out.invalid.push(await shot(RESET, `10.0.1.${i}`, { email: { nested: i }, identifier: [i] }));
    out.invalidLogin = await shot('/auth/login', '10.0.0.4', { email: { nested: 1 }, password: 'x', beatgalerUserId: [1] });
    // N4: un cuerpo que no es un objeto JSON no se salta el límite de la dirección.
    out.badBody = [];
    for (let i = 0; i < 7; i++) out.badBody.push(await shot(RESET, '10.0.2.1', 'not-an-object'));
    // X139: parámetros repetidos en un GET no terminan el proceso.
    const repeated = await send('GET', '/auth/oauth/x/callback?state=a&state=b&code=c&code=d', { headers: { 'x-forwarded-for': '10.0.3.1' } });
    out.repeated = repeated.status;
    out.after = await shot('/auth/login', '10.0.0.5', { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId });
  }, { prepare });
  return out;
}

function absoluteExecArgv() {
  const argv = process.execArgv;
  return argv.map((arg, i) => (/^(--require|-r|--import)$/.test(argv[i - 1] || '') && /^\.{1,2}[\\/]/.test(arg) ? path.resolve(arg) : arg));
}

function runChild() {
  assert.equal(findLocalSecretFiles(path.resolve(__dirname, '../..')).length, 0, 'requires a clean Cloud checkout');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-durable-limits-'));
  try {
    const preloads = ['catalog-net-guard.cjs', 'no-dotenv.cjs', 'pg-port-guard.cjs'];
    const args = preloads.flatMap(file => ['--require', path.join(__dirname, 'helpers', file)]);
    const child = spawnSync(process.execPath, [...absoluteExecArgv(), ...args, __filename, '--child'], {
      cwd: scratch,
      env: {
        SystemRoot: process.env.SystemRoot,
        TEMP: scratch,
        TMP: scratch,
        NODE_ENV: 'test',
        BEATGALER_STATE_DIR: scratch,
        DIRECT_DIAGNOSTICS_DIR: process.env.DIRECT_DIAGNOSTICS_DIR || scratch,
        CATALOG_NET_POLICY: 'loopback',
        AWS_EC2_METADATA_DISABLED: 'true',
      },
      encoding: 'utf8',
      timeout: 90000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, `Cloud child failed:\n${child.stdout}${child.stderr}`);
    return JSON.parse(child.stdout.split('@@')[1]);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--child') {
  childScenario().then(
    result => { process.stdout.write(`@@${JSON.stringify(result)}`); process.exit(0); },
    error => { console.error(error); process.exit(1); },
  );
} else {
  let result;
  const run = () => (result ??= runChild());

  test('N4: un tercero agota su límite con el email de la dueña, pero ella puede pedir su reset desde su dirección', () => {
    const { attacker, owner } = run();
    assert.deepEqual(attacker.slice(0, 3).map(([status]) => status), [202, 202, 202]);
    assert.deepEqual(attacker.slice(3), [[429, 'AUTH_RATE_LIMITED'], [429, 'AUTH_RATE_LIMITED']]);
    assert.equal(owner[0], 202);
  });

  test('N4: con el límite de la dirección agotado, lo rechazado no gasta los límites compartidos', () => {
    const { burst, spent } = run();
    assert.deepEqual(burst.map(([status]) => status), [202, 202, 202, 202, 202, 202, 429, 429]);
    assert.equal(spent[`${RESET}:ip`], 8, 'la dirección cuenta cada intento');
    assert.equal(spent[`${RESET}:target`], 6, 'el destino solo cuenta lo admitido por la dirección');
    assert.equal(spent[`${RESET}:email`], 6, 'el cupo por email solo cuenta lo admitido');
    assert.equal(spent['auth-email-send:global'], 6, 'el límite global solo cuenta lo admitido');
  });

  test('X139: un campo con un tipo inesperado no termina el proceso y cuenta como intento en una clave común', () => {
    const { invalid, invalidLogin, after } = run();
    // Desde direcciones distintas: solo la clave común los limita.
    for (const [status] of invalid.slice(0, 3)) assert.ok(status < 500, String(status));
    assert.deepEqual(invalid.slice(3), [[429, 'AUTH_RATE_LIMITED'], [429, 'AUTH_RATE_LIMITED']]);
    // En la entrada se rechaza antes de cualquier trabajo (sin KDF ni PostgreSQL).
    assert.deepEqual(invalidLogin, [401, 'EMAIL_LOGIN_REQUIRED']);
    assert.equal(after[0], 200, 'el proceso sigue atendiendo');
  });

  test('N4 y X139: un cuerpo no válido cuenta por dirección; parámetros repetidos no terminan el proceso', () => {
    const { badBody, repeated, after } = run();
    assert.deepEqual(badBody.slice(0, 6).map(([status]) => status), Array(6).fill(400));
    assert.deepEqual(badBody[6], [429, 'AUTH_RATE_LIMITED']);
    assert.ok(repeated >= 400 && repeated < 500, String(repeated));
    assert.equal(after[0], 200, 'el proceso sigue atendiendo');
  });
}
