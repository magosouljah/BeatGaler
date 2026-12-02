'use strict';

// H9 y X137 con los bloqueos, los tipos y los índices reales de PostgreSQL.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createPendingSignupRuntime, activationLockKey } = require('../pending-signup-runtime');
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
