'use strict';

// M7.5n-n3b (R1), defensa (b): el server.js REAL con autoridad PostgreSQL EFÍMERA (solo `node scripts/run-cloud-tests.mjs
// --integration`) entrega a session-security, http-containment y account-lifecycle el MISMO `readIdentity` del cutover; si
// cualquiera de ellos lo pierde, el arranque falla cerrado (no cae en silencio a la vía JSON). En modo json sin PostgreSQL
// el arranque sigue llegando a listen sin el puerto.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { bootCloud } = require('./helpers/boot-gates.cjs');

const { Pool } = require(path.join(__dirname, '..', 'node_modules', 'pg'));
const { applyMigrations } = require('../postgres-migrations');

const DATABASE_URL = process.env.DATABASE_URL || '';
const PG_ALLOW = process.env.BEATGALER_TEST_PG_ALLOW || '';
assert.ok(DATABASE_URL && PG_ALLOW, 'Requiere la base efímera del runner (DATABASE_URL y BEATGALER_TEST_PG_ALLOW).');
assert.ok(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(DATABASE_URL).hostname), 'Solo PostgreSQL efímero en loopback.');

const SNAPSHOT = crypto.createHash('sha256').update('identity-reader-boot-snapshot').digest('hex');
const PG_ENV = {
  BEATGALER_POSTGRES_ENABLED: 'true',
  DATABASE_URL,
  BEATGALER_POSTGRES_SSL_MODE: 'disable',
  BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
  BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256: SNAPSHOT,
  BEATGALER_SECRET_ENVELOPE_KEY_B64: Buffer.alloc(32, 7).toString('base64'),
};
const READERS = { sessionSecurity: 'session-security', httpContainment: 'http-containment', accountLifecycle: 'account-lifecycle' };
const boot = (env) => bootCloud(env, { pgAllow: PG_ALLOW, timeoutMs: 90_000, preloads: ['identity-reader-probe-preload.cjs'] });
function readersSeen(output) {
  const seen = {};
  for (const [, key, status] of output.matchAll(/^BOOT_IDENTITY_READER (\S+) (\S+)\s*$/gm)) seen[key] = status;
  return seen;
}

test.before(async () => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1, ssl: false });
  try {
    await applyMigrations(pool);
    await pool.query(`INSERT INTO control_plane_cutovers(id, snapshot_sha256, state) VALUES ('legacy-json-v1', $1, 'READY')
      ON CONFLICT (id) DO UPDATE SET snapshot_sha256 = EXCLUDED.snapshot_sha256, state = 'READY'`, [SNAPSHOT]);
  } finally { await pool.end(); }
});

test('authority=postgres: server.js real entrega el readIdentity del cutover a los tres lectores y arranca', async () => {
  const r = await boot(PG_ENV);
  assert.equal(r.failureMessage, null, r.output.slice(-1500));
  assert.equal(r.listening, true, r.output.slice(-1500));
  assert.deepEqual(readersSeen(r.output), { accountLifecycle: 'cutover', sessionSecurity: 'cutover', httpContainment: 'cutover' }, r.output.slice(-1500));
});

for (const [key, name] of Object.entries(READERS)) {
  test(`authority=postgres: sin readIdentity en ${name} el arranque falla cerrado`, async () => {
    const r = await boot({ ...PG_ENV, BOOT_IDENTITY_PROBE_STRIP: key });
    assert.equal(r.listening, false, r.output.slice(-1500));
    assert.match(r.failureMessage || '', new RegExp(`^${name} requires readIdentity from the PostgreSQL control-plane cutover`), r.output.slice(-1500));
    assert.notEqual(r.exitCode, 0);
  });
}

test('modo json sin PostgreSQL: arranca sin readIdentity (comportamiento previo)', async () => {
  const r = await boot({});
  assert.equal(r.failureMessage, null, r.output.slice(-1500));
  assert.equal(r.listening, true, r.output.slice(-1500));
  assert.deepEqual(readersSeen(r.output), { accountLifecycle: 'missing', sessionSecurity: 'missing', httpContainment: 'missing' }, r.output.slice(-1500));
});
