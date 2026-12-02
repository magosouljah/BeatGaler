'use strict';

// H9, N5 y X137 con los bloqueos, los tipos y los índices reales de PostgreSQL.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createPendingSignupRuntime, activationLockKey, digest } = require('../pending-signup-runtime');
const { createPendingSignupService } = require('../pending-signup-service');
const { createIdentityClaim, emailKey, lockIdentityKey } = require('../identity-claims');


async function mailboxProof(pool) {
  const runtime = createPendingSignupRuntime({
    pool, keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 }, env: { BEATGALER_SIGNUP_PEPPER: 'p'.repeat(32) },
  });
  const input = { email: 'alta@example.test', usernameBase: 'reciente', password: 'clave-inventada' };
  const started = await runtime.create(input);
  const access = { signupId: started.signup_id, continuationSecret: started.continuation_secret };
  const row = async () => (await pool.query('SELECT status,verified_at FROM pending_signups WHERE id=$1', [started.signup_id])).rows[0];
  const set = (status, verified) => pool.query(
    "UPDATE pending_signups SET status=$2,verified_at=CASE WHEN $3::boolean THEN now() END WHERE id=$1", [started.signup_id, status, verified]);

  const db = await pool.connect();
  try {
    await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [activationLockKey(started.signup_id)]);
    for (const status of ['VERIFIED', 'RETRYABLE']) {
      await set(status, false);
      await assert.rejects(runtime.claimActivation({ ...access, db }), { code: 'SIGNUP_NOT_VERIFIED' });
      assert.deepEqual(await row(), { status, verified_at: null });
    }
    for (const status of ['PROVISIONING', 'ACTIVE', 'RETRYABLE']) {
      await set('DELIVERY_PENDING', false);
      await assert.rejects(runtime.setActivationState(started.signup_id, status, { db }), { code: 'SIGNUP_ACTIVATION_PENDING' });
    }
    await set('RETRYABLE', true);
    assert.equal((await runtime.claimActivation({ ...access, db })).claimed, true);
    await runtime.setActivationState(started.signup_id, 'PROVISIONING', { db });
    await runtime.setActivationState(started.signup_id, 'RETRYABLE', { db, errorCode: 'PRUEBA' });
  } finally {
    await db.query('SELECT pg_advisory_unlock_all()');
    db.release();
  }
  await runtime.resend(access);
  assert.deepEqual(await row(), { status: 'DELIVERY_PENDING', verified_at: null });

  // Mientras otra conexión la activa, no se puede empezar de nuevo; después, sí.
  const holder = await pool.connect();
  try {
    await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [activationLockKey(started.signup_id)]);
    await assert.rejects(runtime.create(input), { code: 'SIGNUP_ACTIVATION_PENDING' });
    await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [activationLockKey(started.signup_id)]);
  } finally {
    holder.release();
  }
  assert.equal((await runtime.create(input)).signup_id, started.signup_id);
}

// N5 (puente de main hasta P10): sin prueba de buzón, otra clave sustituye el alta en el mismo ID solo con cuota; los códigos
// fallidos cuentan por email en una ventana de una hora, también el correcto queda bloqueado dentro de ella.
async function replacementAndCodeQuota(pool) {
  const env = { BEATGALER_SIGNUP_PEPPER: 'q'.repeat(32) };
  const runtime = createPendingSignupRuntime({ pool, keyring: { key: Buffer.alloc(32, 9), keyVersion: 1 }, env });
  const service = createPendingSignupService({ pool, runtime, env });
  const email = 'n5@example.test';
  const row = async () => (await pool.query(
    'SELECT id,status,password_hash,continuation_hash,manual_code_hash FROM pending_signups WHERE email_normalized=$1', [email])).rows[0];
  // Un código conocido para el reto vigente: el real solo viaja cifrado en el outbox.
  const knownCode = () => pool.query('UPDATE pending_signups SET manual_code_hash=$2 WHERE email_normalized=$1',
    [email, digest(env.BEATGALER_SIGNUP_PEPPER, 'code', '123456')]);
  let password = 0;
  const begin = replaceAllowed => service.begin({ email, usernameBase: 'npuente', password: `clave-n5-${password += 1}-x`, replaceAllowed });

  const first = await begin(true);
  assert.equal(first.created, true);
  const before = await row();
  const refused = await begin(false);
  assert.deepEqual([refused.created, refused.reason, refused.signup_id], [false, 'pending_exists', undefined], 'sin cuota: 202 habitual');
  assert.deepEqual(await row(), before, 'sin cuota no cambia nada');

  const replaced = await begin(true);
  assert.deepEqual([replaced.created, replaced.signup_id], [true, first.signup_id], 'con cuota sustituye en el mismo ID');
  const after = await row();
  assert.notEqual(after.password_hash, before.password_hash);
  assert.notEqual(after.continuation_hash, before.continuation_hash);
  await assert.rejects(runtime.verify({ signupId: first.signup_id, continuationSecret: first.continuation_secret, challenge: '123-456' }),
    { code: 'SIGNUP_CONTINUATION_INVALID' }, 'la continuación anterior deja de valer');

  let current = replaced;
  const wrong = () => runtime.verify({ signupId: current.signup_id, continuationSecret: current.continuation_secret, challenge: '000-000' });
  for (let round = 0; round < 5; round += 1) {
    if (round) current = await begin(true);
    await knownCode();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await assert.rejects(wrong(), { code: attempt < 5 ? 'SIGNUP_CHALLENGE_INVALID' : 'SIGNUP_CHALLENGE_LOCKED' });
    }
  }
  current = await begin(true);
  await knownCode();
  const right = () => runtime.verify({ signupId: current.signup_id, continuationSecret: current.continuation_secret, challenge: '123-456' });
  await assert.rejects(right(), { code: 'SIGNUP_CHALLENGE_LOCKED' }, '25 fallos en la hora bloquean también el correcto');
  await pool.query(`UPDATE auth_rate_limit_buckets SET window_started_at=now() - interval '2 hours', expires_at=now() - interval '1 hour'
    WHERE scope='signup-code-failures:email'`);
  assert.equal((await right()).verified, true, 'vencida la ventana, el código correcto vale');

  const proven = await row();
  const late = await begin(true);
  assert.deepEqual([late.created, late.reason], [false, 'pending_exists'], 'con prueba de buzón ya no se sustituye');
  assert.deepEqual(await row(), proven);
}

async function identityClaims(pool) {
  const withIdentityClaim = createIdentityClaim({ pool, flush: async () => {} });
  const insert = (client, id, email) => client.query(
    "INSERT INTO users(id,username,username_source,email) VALUES($1,$2,'beatgaler',$3)", [id, `${id}#0001`, email]);
  const email = 'Compartido@example.test';

  // Otro proceso tiene la clave y todavía no ha confirmado: la comprobación espera y después lo ve.
  const other = await pool.connect();
  try {
    await other.query('BEGIN');
    await lockIdentityKey(other, emailKey(email));
    await insert(other, 'usr_other', email);
    const { pid } = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0];
    const answer = withIdentityClaim(claim => claim.emailAvailable(email.toLowerCase(), 'usr_new'));
    for (const limit = Date.now() + 10_000; ;) {
      const { rows } = await pool.query('SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid]);
      if (rows[0].waiting) break;
      assert.ok(Date.now() < limit, 'la comprobación no llegó a esperar la clave');
    }
    await other.query('COMMIT');
    assert.equal(await answer, false);
  } finally {
    other.release();
  }
  assert.equal(await withIdentityClaim(claim => claim.emailAvailable(email, 'usr_other')), true, 'el suyo está disponible');
  assert.equal(await withIdentityClaim(claim => claim.usernameAvailable('USR_OTHER#0001', 'usr_new')), false);
  await assert.rejects(insert(pool, 'usr_new', email.toUpperCase()), { code: '23505' });

  // Al terminar, también con un error, no queda ninguna clave.
  await assert.rejects(withIdentityClaim(async claim => {
    await claim.emailAvailable('otro@example.test', 'usr_new');
    throw new Error('rechazado');
  }), /rechazado/);
  const { rows } = await pool.query(`SELECT count(*)::int AS held FROM pg_locks l JOIN pg_database d ON d.oid=l.database
    WHERE l.locktype='advisory' AND d.datname=current_database()`);
  assert.equal(rows[0].held, 0);
}

async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 4 });
  try {
    await applyMigrations(pool);
    await mailboxProof(pool);
    await replacementAndCodeQuota(pool);
    await identityClaims(pool);
    console.log('signup identity PostgreSQL integration passed');
  } finally {
    await pool?.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
