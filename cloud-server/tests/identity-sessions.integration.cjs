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

// El COMMIT nunca llega a PostgreSQL. El ejecutor debe destruir el cliente, que revierte.
function dropCommit(pool) {
  let lost = false;
  return { get lost() { return lost; }, async connect() {
    const client = await pool.connect();
    return {
      on: client.on.bind(client),
      removeListener: client.removeListener.bind(client),
      release: client.release.bind(client),
      async query(sql) {
        if (sql !== 'COMMIT' || lost) return client.query(sql);
        lost = true;
        throw Object.assign(new Error('COMMIT no enviado'), { code: 'ECONNRESET' });
      },
    };
  } };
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
      expires_at: resolved.expires_at, installation_id: null, installation_linked_at: null,
      vault_chat_id: null, vault_title: null, vault_created_at: null });
    // El vault llega con la misma consulta, siempre el que está confirmado.
    const createdAt = new Date('2026-12-01T12:34:56.789Z');
    await a.query('INSERT INTO vaults (id, user_id, telegram_chat_id, title, created_at) VALUES ($1, $1, $2, $3, $4)',
      [userId, '-1004500460001', 'Vault', createdAt]);
    const vaultOf = async () => {
      const { vault_chat_id: chat, vault_title: title, vault_created_at: created } = await B.resolve(hash);
      return [chat, title, created];
    };
    assert.deepEqual(await vaultOf(), ['-1004500460001', 'Vault', createdAt]);
    await a.query("UPDATE vaults SET telegram_chat_id = '-1004500460002', title = NULL WHERE user_id = $1", [userId]);
    assert.deepEqual(await vaultOf(), ['-1004500460002', null, createdAt]);
    await a.query('DELETE FROM vaults WHERE user_id = $1', [userId]);
    assert.deepEqual(await vaultOf(), [null, null, null]);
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

  const newInstallation = () => ({ installationId: `install_${randomUUID()}` });
  const ownerOf = async ({ installationId }) => (await a.query(
    'SELECT user_id FROM account_installations WHERE installation_id=$1', [installationId])).rows[0]?.user_id ?? null;

  await t.test('E3: la consulta de la sesión distingue sin instalación, instalación propia y sin dueño autorizado', async () => {
    const userId = await seedUser(a);
    const rival = await seedUser(a);
    const installation = newInstallation();
    const fields = async hash => {
      const { installation_id: id, installation_linked_at: linkedAt } = await B.resolve(hash);
      return [id, linkedAt instanceof Date];
    };
    const unbound = sha256String(await A.issue({ userId }));
    const bound = sha256String(await A.issue({ userId, installation }));
    assert.deepEqual(await fields(unbound), [null, false]);
    assert.deepEqual(await fields(bound), [installation.installationId, true]);
    assert.equal(await A.unlink({ userId, sessionHash: bound, ...installation }), true);
    assert.deepEqual(await fields(bound), [installation.installationId, false]);
    const other = sha256String(await A.issue({ userId: rival, installation }));
    assert.deepEqual(await fields(bound), [installation.installationId, false], 'el dueño es otro');
    assert.deepEqual(await fields(other), [installation.installationId, true]);
    await a.query(`INSERT INTO account_installations (installation_id, reserved_by, reserved_until)
      VALUES ($1, 'signup:unit', now() + interval '1 minute')`, [`${installation.installationId}_reserved`]);
    await a.query('UPDATE auth_sessions SET installation_id=$2 WHERE session_key_hash=$1', [bound, `${installation.installationId}_reserved`]);
    assert.deepEqual(await fields(bound), [`${installation.installationId}_reserved`, false], 'una reserva no es un vínculo');
  });

  await t.test('E3: login y vínculo son atómicos: conflicto, reserva ajena, fallo o clave cambiada no dejan nada', async () => {
    const userId = await seedUser(a);
    const rival = await seedUser(a);
    const taken = newInstallation();
    await A.issue({ userId: rival, installation: taken });
    const reserved = newInstallation();
    await a.query(`INSERT INTO account_installations (installation_id, reserved_by, reserved_until)
      VALUES ($1, 'oauth:unit', now() + interval '1 minute')`, [reserved.installationId]);
    const free = newInstallation();
    const failing = authority(a, async () => { throw new Error('fallo antes de COMMIT'); });
    for (const [run, code] of [
      [() => B.issue({ userId, installation: taken }), 'INSTALLATION_CONFLICT'],
      [() => B.issue({ userId, installation: reserved }), 'INSTALLATION_CLAIM_BUSY'],
      [() => B.issue({ userId, installation: { ...free, token: 'oauth:other' } }), 'INSTALLATION_RESERVATION_LOST'],
      [() => failing.issue({ userId, installation: free }), 'IDENTITY_TX_ABORTED'],
      [() => B.issue({ userId, installation: free, credential: { hash: 'x', salt: 'x', algorithm: 'x' } }), INVALID.code],
      [() => B.issue({ userId, installation: free, beforeCommit() { throw Object.assign(new Error('x'), INVALID); } }), INVALID.code],
    ]) await assert.rejects(run(), { code });
    assert.deepEqual(await A.list(userId), []);
    assert.equal(await ownerOf(taken), rival);
    assert.equal((await a.query('SELECT reserved_by FROM account_installations WHERE installation_id=$1', [reserved.installationId])).rows[0].reserved_by, 'oauth:unit');
    assert.equal((await a.query('SELECT 1 FROM account_installations WHERE installation_id=$1', [free.installationId])).rowCount, 0);
  });

  await t.test('E3: dos usuarios a la vez: gana el primer COMMIT y el otro no deja vínculo ni sesión', async () => {
    for (const abort of [false, true]) {
      const [first, second] = [await seedUser(a), await seedUser(a)];
      const installation = newInstallation();
      const ready = gate();
      const release = gate();
      const held = authority(a, async () => {
        ready.open();
        await release.wait;
        if (abort) throw new Error('el primero revierte');
      });
      const [x, y] = await race(() => held.issue({ userId: first, installation }), () => B.issue({ userId: second, installation }),
        a, b, ready.wait, release.open);
      assert.equal(x.error?.code, abort ? 'IDENTITY_TX_ABORTED' : undefined);
      assert.equal(y.error?.code, abort ? undefined : 'INSTALLATION_CONFLICT');
      assert.equal(await ownerOf(installation), abort ? second : first);
      assert.equal((await A.list(first)).length, abort ? 0 : 1);
      assert.equal((await A.list(second)).length, abort ? 1 : 0);
    }
  });

  await t.test('E3: link y unlink revalidan la sesión, también frente a un borrado que no bloquea al usuario', async () => {
    const deleteSession = hash => b.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [hash]);
    for (const command of ['link', 'unlink']) {
      const userId = await seedUser(a);
      const installation = newInstallation();
      const run = (sessions, sessionHash) => (command === 'link'
        ? sessions.link({ userId, sessionHash, installation })
        : sessions.unlink({ userId, sessionHash, ...installation }));
      const prepare = async () => {
        const hash = sha256String(await A.issue({ userId, ...(command === 'unlink' && { installation }) }));
        if (command === 'link') await a.query('DELETE FROM account_installations WHERE installation_id=$1', [installation.installationId]);
        return hash;
      };
      // El comando va primero: el borrado espera a su COMMIT.
      let hash = await prepare();
      const held = pauseCommit(a);
      const [changed, deleted] = await race(() => run(held.sessions, hash), () => deleteSession(hash), a, b, held.ready, held.release);
      assert.ifError(changed.error);
      assert.equal(deleted.value?.rowCount, 1);
      assert.equal(await ownerOf(installation), command === 'link' ? userId : null);

      // El borrado va primero: el comando espera la fila, ya no la encuentra y revierte el vínculo.
      hash = await prepare();
      const before = await ownerOf(installation);
      const client = await a.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [hash]);
        const late = settlement(run(B, hash));
        await waitForLock(a, b);
        await client.query('COMMIT');
        assert.equal((await late).error?.code, INVALID.code);
      } finally {
        client.release();
      }
      assert.equal(await ownerOf(installation), before);
      assert.equal(before, command === 'link' ? null : userId);
    }
  });

  await t.test('E3: logout quita la sesión y solo su vínculo; repetido, no toca el de una entrada posterior', async () => {
    const userId = await seedUser(a);
    const rival = await seedUser(a);
    const installation = newInstallation();
    const first = sha256String(await A.issue({ userId, installation }));
    const cap = await capability(a, userId, first);
    const failing = authority(a, async () => { throw new Error('fallo antes de COMMIT'); });
    await assert.rejects(failing.revoke({ userId, sessionHash: first, ...installation }), { code: 'IDENTITY_TX_ABORTED' });
    assert.ok(await B.resolve(first));
    assert.equal(await ownerOf(installation), userId);
    assert.equal((await cap()).status, 'ACTIVE');
    assert.equal(await B.revoke({ userId, sessionHash: first, ...installation }), 1);
    assert.equal(await ownerOf(installation), null);
    await assertRevoked(cap, 'session_revoke_one');

    const second = sha256String(await A.issue({ userId, installation }));
    assert.equal(await B.revoke({ userId, sessionHash: first, ...installation }), 0);
    assert.equal(await ownerOf(installation), userId);
    await A.unlink({ userId, sessionHash: second, ...installation });
    await A.issue({ userId: rival, installation });
    assert.equal(await B.revoke({ userId, sessionHash: second, ...installation }), 1);
    assert.equal(await ownerOf(installation), rival);
  });

  await t.test('E3: disconnect y logout no quitan la instalación que la sesión dejó, aunque esperen a ese cambio', async () => {
    for (const command of ['unlink', 'revoke']) {
      const userId = await seedUser(a);
      const [before, after] = [newInstallation(), newInstallation()];
      const sessionHash = sha256String(await A.issue({ userId, installation: before }));
      const sharing = sha256String(await A.issue({ userId, installation: before }));
      // /auth/session mueve la sesión y mantiene su transacción abierta. El comando ya leyó la instalación anterior.
      const held = pauseCommit(a);
      const [moved, ended] = await race(() => held.sessions.link({ userId, sessionHash, installation: after }),
        () => B[command]({ userId, sessionHash, ...before }), a, b, held.ready, held.release);
      assert.ifError(moved.error);
      assert.equal(ended.error?.code, command === 'unlink' ? 'INSTALLATION_NOT_AUTHORIZED' : undefined);
      assert.equal(ended.value, command === 'revoke' ? 1 : undefined);
      assert.equal(Boolean(await A.resolve(sessionHash)), command === 'unlink');
      assert.deepEqual([await ownerOf(before), await ownerOf(after)], [userId, userId]);
      assert.ok((await B.resolve(sharing)).installation_linked_at, 'otra sesión sigue autorizada');
    }
  });

  await t.test('E3: si otro borrado elimina la sesión durante el logout, no se quita su vínculo', async () => {
    const userId = await seedUser(a);
    const installation = newInstallation();
    const sessionHash = sha256String(await A.issue({ userId, installation }));
    const client = await a.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [sessionHash]);
      const logout = settlement(B.revoke({ userId, sessionHash, ...installation }));
      await waitForLock(a, b);
      await client.query('COMMIT');
      assert.deepEqual(await logout, { value: 0 });
    } finally {
      client.release();
    }
    assert.equal(await ownerOf(installation), userId);
    // Una sesión sin instalación (tras un alta) sí usa la que pide.
    const unbound = sha256String(await A.issue({ userId }));
    assert.equal(await B.revoke({ userId, sessionHash: unbound, ...installation }), 1);
    assert.equal(await ownerOf(installation), null);
  });

  await t.test('E3: con el acuse perdido, el testigo exige también el vínculo; un COMMIT no aplicado no deja nada', async () => {
    const unlinkRow = ({ installationId }) => b.query('DELETE FROM account_installations WHERE installation_id=$1', [installationId]);
    for (const command of ['issue', 'link', 'linkNewAccount']) {
      for (const mode of ['confirmed', 'unlinked', 'new-command', 'not-applied']) {
        const userId = await seedUser(a);
        const installation = newInstallation();
        const sessionHash = sha256String(await A.issue({ userId }));
        if (command === 'linkNewAccount') {
          installation.token = `signup:${randomUUID()}`;
          await a.query(`INSERT INTO account_installations (installation_id, reserved_by, reserved_until)
            VALUES ($1, $2, now() + interval '1 minute')`, [installation.installationId, installation.token]);
        }
        const lost = mode === 'not-applied' ? dropCommit(a) : loseCommitAck(a, async () => {
          if (mode === 'unlinked') await unlinkRow(installation);
          if (mode === 'new-command') await B.revokeAll({ userId, exceptHash: sessionHash });
        });
        const sessions = createIdentitySessions({ pool: a, transactions: createIdentityTransactions({ pool: lost }) });
        const run = sessions[command]({ userId, sessionHash, installation });
        if (mode === 'confirmed') await run;
        else await assert.rejects(run, INDETERMINATE, `${command}/${mode}`);
        assert.ok(lost.lost);
        assert.equal(await ownerOf(installation), ['confirmed', 'new-command'].includes(mode) ? userId : null, `${command}/${mode}`);
        if (mode === 'not-applied') assert.equal((await A.list(userId)).length, 1);
      }
    }
  });

  await t.test('S1 (main 7acbd44): la sesión 500 no cierra ninguna; la 501 cierra la más antigua; antes, las caducadas', async () => {
    const userId = await seedUser(a);
    const hashOf = minutes => b.query("SELECT encode(sha256(('s1-' || $1::text)::bytea), 'hex') AS hash", [minutes])
      .then(({ rows }) => rows[0].hash);
    const has = async minutes => (await b.query('SELECT 1 FROM auth_sessions WHERE session_key_hash = $1', [await hashOf(minutes)])).rowCount === 1;
    const count = async () => (await b.query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id = $1', [userId])).rows[0].n;
    // 499 vigentes; la de 499 minutos es la más antigua.
    await a.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
      SELECT encode(sha256(('s1-' || g)::bytea), 'hex'), $1, now() - g * interval '1 minute', now() + interval '1 day'
      FROM generate_series(1, 499) AS g`, [userId]);
    const first = sha256String(await A.issue({ userId }));
    assert.equal(await count(), 500);
    assert.equal(await has(499), true, 'la 500 no cierra ninguna');
    const second = sha256String(await A.issue({ userId }));
    assert.equal(await count(), 500);
    assert.deepEqual([await has(499), await has(498)], [false, true], 'la 501 cierra solo la más antigua');
    // Una caducada, aunque sea reciente, sale antes que la más antigua vigente.
    await a.query("UPDATE auth_sessions SET expires_at = now() - interval '1 second' WHERE session_key_hash = $1", [await hashOf(1)]);
    await A.issue({ userId });
    assert.equal(await count(), 500);
    assert.deepEqual([await has(1), await has(498)], [false, true]);
    assert.ok(await B.resolve(first) && await B.resolve(second), 'las nuevas siguen vivas');
  });
});
