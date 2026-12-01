'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { Pool } = require('pg');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { sha256String } = require('../auth-helpers');
const { createIdentitySessions } = require('../identity-sessions');
const { createIdentityTransactions } = require('../identity-transaction');
const { hashPassword } = require('../password-kdf');
const { applyMigrations } = require('../postgres-migrations');

const INVALID = { code: 'SESSION_INVALID' };
const INDETERMINATE = { code: 'IDENTITY_COMMIT_INDETERMINATE' };
const lockUser = (client, id) => client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [id]);
const tombstone = (client, id) => client.query(`INSERT INTO account_tombstones (user_id, source, deleted_at)
  VALUES ($1, 'ACCOUNT_DELETE', now())`, [id]);

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

function authority(pool, afterWork) {
  const executor = createIdentityTransactions({ pool });
  return createIdentitySessions({ pool, transactions: {
    run(work, options) {
      return executor.run(async tx => {
        const result = await work(tx);
        if (afterWork) await afterWork();
        return result;
      }, { ...options, lockTimeoutMs: 4000, timeoutMs: 7500 });
    },
  } });
}

function pauseCommit(pool) {
  const ready = gate();
  const release = gate();
  return { ready: ready.wait, release: release.open, sessions: authority(pool, async () => {
    ready.open();
    await release.wait;
  }) };
}

async function waitForLock(observer, pool) {
  const applicationName = pool.options.application_name;
  for (let i = 0; i < 200; i++) {
    const { rows } = await observer.query(`SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'
    ) AS blocked`, [applicationName]);
    if (rows[0].blocked) return;
    await sleep(10);
  }
  assert.fail('El segundo proceso no llegó a esperar el bloqueo.');
}

const settlement = promise => promise.then(value => ({ value }), error => ({ error }));

async function race(first, second, observer, secondPool, ready, release) {
  const a = settlement(first());
  let b;
  try {
    await Promise.race([ready, a.then(() => assert.fail('La primera operación terminó antes de ceder el bloqueo.'))]);
    b = settlement(second());
    await waitForLock(observer, secondPool);
  } finally {
    release();
    await Promise.all([a, b]);
  }
  return Promise.all([a, b]);
}

async function withLockedUser(pool, userId, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUser(client, userId);
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function loseCommitAck(pool, afterApplied = async () => {}) {
  let lost = false;
  const harness = { get lost() { return lost; }, async connect() {
    const client = await pool.connect();
    return {
      on: client.on.bind(client),
      removeListener: client.removeListener.bind(client),
      release: client.release.bind(client),
      async query(sql) {
        const result = await client.query(sql);
        if (sql === 'COMMIT' && !lost) {
          assert.equal(result.command, 'COMMIT');
          lost = true;
          await afterApplied();
          throw Object.assign(new Error('acuse perdido en el límite del cliente'), { code: 'ECONNRESET' });
        }
        return result;
      },
    };
  } };
  return harness;
}

async function seedUser(pool, credential) {
  const id = `sessions_${randomUUID()}`;
  await pool.query(`INSERT INTO users (id, username, email, password_hash, password_salt, password_hash_algorithm, username_source)
    VALUES ($1, $1, $2, $3, $4, $5, 'beatgaler')`,
  [id, `${id}@example.test`, credential?.hash, credential?.salt, credential?.algorithm]);
  return id;
}

async function capability(pool, userId, hash, status = 'ACTIVE') {
  const id = sha256String(randomUUID());
  await pool.query(`INSERT INTO direct_capabilities (
    capability_hash, internal_operation_id, user_id, tenant_id, installation_id, auth_session_hash,
    session_id, generation, vault_scope, operation_type, object_scope, status, issued_at, expires_at,
    authorized_at, consumed_at)
    VALUES ($1,$1,$2,$2,'install',$3,'session',1,'vault','upload','{}',$4,now(),now()+interval '1 hour',
      CASE WHEN $4 IN ('AUTHORIZED','CONSUMED') THEN now() END, CASE WHEN $4 = 'CONSUMED' THEN now() END)`,
  [id, userId, hash, status]);
  return async () => (await pool.query(`SELECT status, revoked_at, revoke_reason
    FROM direct_capabilities WHERE capability_hash = $1`, [id])).rows[0];
}

async function assertRevoked(read, reason) {
  const record = await read();
  assert.equal(record.status, 'REVOKED');
  assert.equal(record.revoke_reason, reason);
  assert.ok(record.revoked_at instanceof Date);
}

test('autoridad de sesiones entre dos pools de PostgreSQL efímero', { timeout: 60_000 }, async t => {
  const { url } = runnerDatabase();
  const pools = ['a', 'b'].map(side => new Pool({ connectionString: url, ssl: false, max: 3,
    application_name: `identity_sessions_${side}_${randomUUID()}`, connectionTimeoutMillis: 3000 }));
  const [a, b] = pools;
  for (const pool of pools) pool.on('error', () => {});
  t.after(() => Promise.all(pools.map(pool => pool.end())));
  await applyMigrations(a);
  const A = authority(a);
  const B = authority(b);

  await t.test('visibilidad inmediata; expiración, revocación, lápida y hash inexistente', async () => {
    const userId = await seedUser(a);
    const hash = sha256String(await A.issue({ userId }));
    const resolved = await B.resolve(hash);
    assert.deepEqual(resolved, { user_id: userId, username: userId, username_source: 'beatgaler', email: `${userId}@example.test`,
      expires_at: resolved.expires_at });
    const [{ created_at, expires_at }] = await B.list(userId);
    assert.equal(expires_at - created_at, 30 * 24 * 60 * 60 * 1000);
    assert.deepEqual(expires_at, resolved.expires_at);
    assert.equal(await B.resolve(sha256String('unknown')), null);
    await a.query(`UPDATE auth_sessions SET created_at=now()-interval '2 hours',
      expires_at=now()-interval '1 hour' WHERE session_key_hash=$1`, [hash]);
    assert.equal(await B.resolve(hash), null);
    assert.deepEqual(await B.list(userId), []);
    await assert.rejects(B.rotate({ userId, sessionHash: hash }), INVALID);
    const revoked = sha256String(await A.issue({ userId }));
    const cap = await capability(a, userId, revoked);
    assert.equal(await B.revoke({ userId, sessionHash: revoked }), 1);
    assert.equal(await B.revoke({ userId, sessionHash: revoked }), 0);
    assert.equal(await A.resolve(revoked), null);
    await assertRevoked(cap, 'session_revoke_one');
    const deleted = sha256String(await A.issue({ userId }));
    await withLockedUser(a, userId, client => tombstone(client, userId));
    assert.equal(await B.resolve(deleted), null);
    assert.deepEqual(await B.list(userId), []);
    await assert.rejects(B.issue({ userId }), INVALID);
    await assert.rejects(B.issue({ userId: 'missing_user' }), INVALID);
  });

  await t.test('login primero, borrado después bajo el mismo bloqueo', async () => {
    const userId = await seedUser(a);
    const held = pauseCommit(a);
    const [login, deletion] = await race(
      () => held.sessions.issue({ userId }),
      () => withLockedUser(b, userId, async client => {
        await tombstone(client, userId);
        const deleted = await client.query('DELETE FROM auth_sessions WHERE user_id=$1', [userId]);
        assert.equal(deleted.rowCount, 1);
      }), a, b, held.ready, held.release);
    assert.ifError(login.error);
    assert.ifError(deletion.error);
    assert.equal(await A.resolve(sha256String(login.value)), null);
  });

  await t.test('borrado primero: el login revalida la lápida después del bloqueo', async () => {
    const userId = await seedUser(a);
    const ready = gate();
    const release = gate();
    const [deletion, login] = await race(
      () => withLockedUser(a, userId, async client => { await tombstone(client, userId); ready.open(); await release.wait; }),
      () => B.issue({ userId }), a, b, ready.wait, release.open);
    assert.ifError(deletion.error);
    assert.equal(login.error?.code, INVALID.code);
    assert.equal((await a.query('SELECT 1 FROM auth_sessions WHERE user_id=$1', [userId])).rowCount, 0);
  });

  await t.test('el login pierde ante el cambio de clave y valida los tres componentes de la credencial', async () => {
    const salt = '0123456789abcdef0123456789abcdef';
    const credential = { hash: await hashPassword('fixture-original', salt), salt, algorithm: 'scrypt' };
    const nextHash = await hashPassword('fixture-replacement', salt);
    const userId = await seedUser(a, credential);
    const ready = gate();
    const release = gate();
    const [change, login] = await race(() => withLockedUser(a, userId, async client => {
      await client.query('UPDATE users SET password_hash=$2 WHERE id=$1', [userId, nextHash]);
      ready.open();
      await release.wait;
    }), () => B.issue({ userId, credential }), a, b, ready.wait, release.open);
    assert.ifError(change.error);
    assert.equal(login.error?.code, INVALID.code);
    for (const stale of [{ hash: nextHash, salt: 'obsolete' }, { hash: nextHash, algorithm: 'obsolete' }]) {
      await assert.rejects(B.issue({ userId, credential: { ...credential, ...stale } }), INVALID);
    }
    assert.deepEqual(await A.list(userId), []);
    assert.match(await B.issue({ userId, credential: { ...credential, hash: nextHash } }), /^[A-Za-z0-9_-]{43}$/);
  });

  await t.test('login y revokeAll se serializan en ambos órdenes', async () => {
    for (const loginFirst of [true, false]) {
      const userId = await seedUser(a);
      const held = pauseCommit(a);
      const issue = sessions => sessions.issue({ userId });
      const revoke = sessions => sessions.revokeAll({ userId });
      const [first, second] = await race(
        () => (loginFirst ? issue : revoke)(held.sessions), () => (loginFirst ? revoke : issue)(B),
        a, b, held.ready, held.release);
      assert.ifError(first.error);
      assert.ifError(second.error);
      const [login, revocation] = loginFirst ? [first, second] : [second, first];
      assert.equal(revocation.value, loginFirst ? 1 : 0);
      assert.equal(Boolean(await A.resolve(sha256String(login.value))), !loginFirst);
    }
  });

  await t.test('doble rotación: solo una gana, conserva fechas y revoca capacidades del hash antiguo', async () => {
    const userId = await seedUser(a);
    const sessionHash = sha256String(await A.issue({ userId }));
    const [before] = await B.list(userId);
    const cap = await capability(a, userId, sessionHash, 'AUTHORIZED');
    const consumed = await capability(a, userId, sessionHash, 'CONSUMED');
    const held = pauseCommit(a);
    const [first, second] = await race(() => held.sessions.rotate({ userId, sessionHash }),
      () => B.rotate({ userId, sessionHash }), a, b, held.ready, held.release);
    assert.ifError(first.error);
    assert.equal(second.error?.code, INVALID.code);
    const replacement = sha256String(first.value);
    assert.equal(await B.resolve(sessionHash), null);
    assert.equal((await B.resolve(replacement)).user_id, userId);
    assert.ok((await B.list(userId)).every(row => row.session_key_hash === replacement));
    const [after] = await B.list(userId);
    assert.deepEqual(after.created_at, before.created_at);
    assert.deepEqual(after.expires_at, before.expires_at);
    await assertRevoked(cap, 'password_change');
    assert.equal((await consumed()).status, 'CONSUMED');
  });

  await t.test('revokeAll excluye el hash elegido y deja intacto otro usuario', async () => {
    const userId = await seedUser(a);
    const other = await seedUser(b);
    const exceptHash = sha256String(await A.issue({ userId }));
    const removed = sha256String(await A.issue({ userId }));
    const cap = await capability(a, userId, removed);
    const exceptCap = await capability(a, userId, exceptHash);
    const otherHash = sha256String(await B.issue({ userId: other }));
    const otherCap = await capability(b, other, otherHash);
    assert.equal(await A.revokeAll({ userId, exceptHash }), 1);
    assert.equal(await B.revokeAll({ userId, exceptHash }), 0);
    assert.ok(await B.resolve(exceptHash));
    assert.equal(await B.resolve(removed), null);
    assert.ok(await B.resolve(otherHash));
    await assertRevoked(cap, 'session_revoke_all');
    assert.equal((await exceptCap()).status, 'ACTIVE');
    assert.equal((await otherCap()).status, 'ACTIVE');
  });

  await t.test('fallo antes de COMMIT revierte emisión y rotación; B avanza mientras A está pendiente', async () => {
    const userId = await seedUser(a);
    const other = await seedUser(b);
    const failing = authority(a, async () => { throw new Error('fallo antes de COMMIT'); });
    await assert.rejects(failing.issue({ userId }), { code: 'IDENTITY_TX_ABORTED' });
    assert.deepEqual(await B.list(userId), []);
    const sessionHash = sha256String(await A.issue({ userId }));
    const cap = await capability(a, userId, sessionHash);
    await assert.rejects(failing.revokeAll({ userId }), { code: 'IDENTITY_TX_ABORTED' });
    assert.ok(await B.resolve(sessionHash));
    assert.equal((await cap()).status, 'ACTIVE');
    const ready = gate();
    const release = gate();
    const pending = settlement(A.rotate({ userId, sessionHash, write: async query => {
      await query('UPDATE users SET username=$2 WHERE id=$1', [userId, `${userId}_changed`]);
      ready.open();
      await release.wait;
      throw new Error('fallo después del trabajo adicional');
    } }));
    try {
      await Promise.race([ready.wait, pending.then(() => assert.fail('La rotación abortó antes del trabajo adicional.'))]);
      assert.equal((await B.resolve(sessionHash)).username, userId);
      assert.equal((await cap()).status, 'ACTIVE');
      assert.ok(await B.resolve(sha256String(await B.issue({ userId: other }))));
    } finally {
      release.open();
      await pending;
    }
    assert.equal((await pending).error?.code, 'IDENTITY_TX_ABORTED');
    assert.equal((await B.resolve(sessionHash)).username, userId);
    assert.equal((await B.list(userId)).length, 1);
    assert.equal((await cap()).status, 'ACTIVE');
    assert.ok(await B.resolve(sha256String(await B.issue({ userId: other }))));
    const replacement = sha256String(await A.rotate({ userId, sessionHash, write: query =>
      query('UPDATE users SET username=$2 WHERE id=$1', [userId, `${userId}_changed`]) }));
    assert.equal(await B.resolve(sessionHash), null);
    assert.equal((await B.resolve(replacement)).username, `${userId}_changed`);
    await assertRevoked(cap, 'password_change');
  });

  await t.test('COMMIT aplicado con acuse perdido: el testigo confirma solo mientras la sesión esté vigente', async () => {
    for (const mode of ['confirmed', 'new-command', 'tombstoned']) {
      const userId = await seedUser(a);
      const lost = loseCommitAck(a, async () => {
        assert.equal((await B.list(userId)).length, 1);
        if (mode === 'new-command') assert.equal(await B.revokeAll({ userId }), 1);
        if (mode === 'tombstoned') await withLockedUser(b, userId, client => tombstone(client, userId));
      });
      const sessions = createIdentitySessions({ pool: a, transactions: createIdentityTransactions({ pool: lost }) });
      const result = sessions.issue({ userId });
      if (mode === 'confirmed') assert.ok(await B.resolve(sha256String(await result)));
      else await assert.rejects(result, INDETERMINATE);
      assert.ok(lost.lost);
    }
  });
});
