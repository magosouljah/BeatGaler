'use strict';

// X126: el vínculo de X y la revocación de su sesión iniciadora se serializan en PostgreSQL, aunque quien borra la
// sesión no bloquee al usuario (como hace el reset heredado hasta E5).
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');
const { sha256String } = require('../auth-helpers');
const { applyMigrations } = require('../postgres-migrations');
const { createProviderIdentityAuthority } = require('../provider-identity-authority');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');

test('el vínculo de X y el borrado de la sesión iniciadora se serializan', { timeout: 30_000 }, async t => {
  const { url } = runnerDatabase();
  const revoker = `revoker_${randomUUID()}`;
  const pool = new Pool({ connectionString: url, ssl: false, max: 3 });
  const other = new Pool({ connectionString: url, ssl: false, max: 1, application_name: revoker });
  t.after(() => Promise.all([pool.end(), other.end()]));
  await applyMigrations(pool);

  const bridge = { adoptIdentityUser() {}, setUsernameByUserId() {} };
  async function seed() {
    const userId = `link_${randomUUID()}`;
    const linkSessionHash = sha256String(userId);
    await pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [userId, `${userId}@example.test`]);
    await pool.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
      VALUES ($1, $2, now(), now() + interval '1 hour')`, [linkSessionHash, userId]);
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
    return { userId, linkSessionHash, identity: { id: `x-${suffix}`, username: `h${suffix}` } };
  }
  const revoke = userId => other.query('DELETE FROM auth_sessions WHERE user_id=$1', [userId]);
  const links = async userId => (await pool.query("SELECT 1 FROM provider_identities WHERE user_id=$1 AND provider='x'", [userId])).rowCount;

  // Se detiene con la transacción de X lista para su COMMIT.
  function pausedPool() {
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    return { ready: ready.promise, release: release.resolve, async connect() {
      const client = await pool.connect();
      return { release: error => client.release(error), async query(sql, values) {
        if (sql === 'COMMIT') { ready.resolve(); await release.promise; }
        return client.query(sql, values);
      } };
    } };
  }
  async function waitForRevoker() {
    for (let i = 0; i < 200; i++) {
      const { rows: [{ blocked }] } = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock') AS blocked`, [revoker]);
      if (blocked) return;
      await sleep(10);
    }
    assert.fail('El borrado de la sesión no esperó a la transacción que vincula X.');
  }

  await t.test('si el vínculo va primero, el borrado espera a su COMMIT', async () => {
    for (const alreadyLinked of [false, true]) {
      const { userId, linkSessionHash, identity } = await seed();
      const input = { identity, linkUserId: userId, linkSessionHash };
      if (alreadyLinked) await createProviderIdentityAuthority({ pool, getBridge: () => bridge }).prepareX(input);
      const paused = pausedPool();
      const linking = createProviderIdentityAuthority({ pool: paused, getBridge: () => bridge }).prepareX(input);
      let revoking;
      try {
        await Promise.race([paused.ready, linking.then(() => assert.fail('El vínculo terminó antes de su COMMIT.'))]);
        revoking = revoke(userId);
        await waitForRevoker();
      } finally {
        paused.release();
        await Promise.allSettled([linking, revoking]);
      }
      assert.equal((await linking).existingUserId, userId);
      assert.equal((await revoking).rowCount, 1);
      assert.equal(await links(userId), 1);
    }
  });

  await t.test('si el borrado va primero, no se vincula ni se modifica una cuenta ya vinculada', async () => {
    const fresh = await seed();
    await revoke(fresh.userId);
    const authority = createProviderIdentityAuthority({ pool, getBridge: () => ({
      setUsernameByUserId() {}, adoptIdentityUser() { assert.fail('no debe adoptar la identidad'); },
    }) });
    const refused = { code: 'OAUTH_LINK_SESSION_INVALID' };
    await assert.rejects(authority.prepareX({ identity: fresh.identity, linkUserId: fresh.userId, linkSessionHash: fresh.linkSessionHash }), refused);
    assert.equal(await links(fresh.userId), 0);

    const linked = await seed();
    const input = { identity: linked.identity, linkUserId: linked.userId, linkSessionHash: linked.linkSessionHash };
    await createProviderIdentityAuthority({ pool, getBridge: () => bridge }).prepareX(input);
    const state = async () => (await pool.query(`SELECT u.username, u.updated_at, p.profile FROM users u
      JOIN provider_identities p ON p.user_id = u.id WHERE u.id=$1`, [linked.userId])).rows;
    const before = await state();
    await revoke(linked.userId);
    await assert.rejects(authority.prepareX({ ...input, identity: { ...linked.identity, username: `r${linked.identity.username}` } }), refused);
    assert.deepEqual(await state(), before);
  });
});
