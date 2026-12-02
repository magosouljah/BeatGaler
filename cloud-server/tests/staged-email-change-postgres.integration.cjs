'use strict';

// X77 con PostgreSQL real: un código de email incorrecto cuenta como intento y se bloquea al quinto.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createStagedEmailChange } = require('../staged-email-change');


async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  try {
    await applyMigrations(pool);
    await pool.query("INSERT INTO users(id,username,username_source,email) VALUES('usr_mail','mail#0001','beatgaler','old@example.test')");
    const deliveries = [];
    const info = { userId: 'usr_mail' };
    const service = createStagedEmailChange({
      pool,
      env: {},
      emailNotifier: async message => { deliveries.push(message); },
      commitLocalEmail: async () => assert.fail('ningún intento debe confirmarse'),
      runtime: { api: { session: {
        sessionInfoFromRequest: () => info,
        consumeReauth: () => ({ ok: true, info, method: 'password' }),
        revokeUserSessions: async () => assert.fail('un código incorrecto no cierra sesiones'),
      } } },
    });
    await service.start({}, 'new@example.test');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await assert.rejects(service.confirm({}, 'emc_incorrecto'), { code: attempt < 5 ? 'EMAIL_CHANGE_INVALID' : 'EMAIL_CHANGE_LOCKED' });
      const { rows } = await pool.query("SELECT attempt_count,state FROM auth_email_changes WHERE user_id='usr_mail'");
      assert.deepEqual(rows, [{ attempt_count: attempt, state: attempt < 5 ? 'PENDING' : 'FAILED' }]);
    }
    await assert.rejects(service.confirm({}, deliveries[0].token), { code: 'EMAIL_CHANGE_INVALID' });
    assert.equal((await pool.query("SELECT email FROM users WHERE id='usr_mail'")).rows[0].email, 'old@example.test');
    console.log('staged-email-change-postgres: PASS');
  } finally {
    await pool?.end();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
