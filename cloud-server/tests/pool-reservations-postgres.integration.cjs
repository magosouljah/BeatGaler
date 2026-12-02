'use strict';

// S1, X140 y N3 en PostgreSQL efímero. Solo con el runner y su centinela.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { runnerDatabase, seedAccount } = require('./helpers/accounts-postgres.cjs');
const { applyMigrations } = require('../postgres-migrations');
const { createPostgresSessionPort } = require('../identity-store');
const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
const { installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
const { createIdentityClaim } = require('../identity-claims');

async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, max: 2 });
  const queuePool = new Pool({ connectionString: url, max: 1 });
  try {
    await applyMigrations(pool);
    const account = await seedAccount(pool, 'limits', 501);
    const other = await seedAccount(pool, 'limits-other', 502);
    const queue = new PostgresControlPlaneRuntime({ pool, queuePool, cryptoConfig: { key: Buffer.alloc(32, 7), keyVersion: 1 } });
    const snapshot = { users: [{ id: account.id, username: 'limits#0001', usernameSource: 'beatgaler', email: account.email }] };
    await installMultiprocessAuthSnapshotCompatibility(queue, queuePool, { initialAuth: snapshot });
    const held = await pool.connect();
    try {
      const claim = createIdentityClaim({ pool, flush: () => queue.flush() });
      await claim(async () => {
        // Ambos clientes del pool compartido están prestados. El delta confirma con el suyo.
        await queue.saveAuthSnapshot({ users: [{ ...snapshot.users[0], username: 'changed#0001' }] });
      });
    } finally {
      held.release();
    }

    const port = createPostgresSessionPort({ pool, flush: () => queue.flush() });
    await pool.query(`INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at)
      SELECT md5(n::text) || md5(n::text),$1,now()-n*interval '1 second',
        CASE WHEN n=501 THEN now()-interval '1 second' ELSE now()+interval '1 day' END
      FROM generate_series(1,501) n`, [account.id]);
    await port.issue({ userId: account.id });
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM auth_sessions WHERE user_id=$1', [account.id])).rows[0].count, 500);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM auth_sessions WHERE session_key_hash IN (repeat(md5('500'),2),repeat(md5('501'),2))")).rows[0].count, 0);

    await pool.query(`INSERT INTO account_installations(installation_id,user_id,linked_at)
      SELECT 'seed-' || n,$1,now() FROM generate_series(1,999) n`, [account.id]);
    const outcomes = await Promise.allSettled(['new-a','new-b'].map(installationId => port.issue({ userId: account.id, installation: { installationId } })));
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'INSTALLATION_LIMIT');
    await port.issue({ userId: account.id, installation: { installationId: 'seed-1' } });
    await assert.rejects(port.issue({ userId: other.id, installation: { installationId: 'seed-1' } }), { code: 'INSTALLATION_CONFLICT' });
    await assert.rejects(port.issue({ userId: other.id, installation: { installationId: 'x'.repeat(161) } }), { code: 'INSTALLATION_ID_INVALID' });
    console.log('pool-reservations-postgres: PASS');
  } finally {
    await Promise.all([pool.end(), queuePool.end()]);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
