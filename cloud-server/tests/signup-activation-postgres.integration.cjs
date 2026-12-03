'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { Pool } = require('pg');
const { stableUserId } = require('../identity-primitives');
const { createIdentityInstallations } = require('../identity-installations');
const { runnerDatabase, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { openAccounts, verifiedSignup } = require('./helpers/u4b-postgres.cjs');
const { activation } = require('./signup-activation-postgres.worker.cjs');

const execute = promisify(execFile);
const stateOf = async (pool, input) => (await pool.query(
  'SELECT status, activation_id FROM pending_signups WHERE id=$1', [input.signupId])).rows[0];

// La concesión y la reserva de su instalación nacen con el mismo plazo (identity-signups.js, claimSignup): vencen juntas.
async function expireLease(pool, input) {
  const { rows: [{ signup, reservation }] } = await pool.query(`WITH s AS (
      UPDATE pending_signups SET activation_until=clock_timestamp()-interval '1 second' WHERE id=$1
      RETURNING installation_id, 'signup:' || id || ':' || activation_id AS token),
    i AS (UPDATE account_installations a SET reserved_until=clock_timestamp()-interval '1 second' FROM s
      WHERE a.installation_id=s.installation_id AND a.user_id IS NULL AND a.reserved_by=s.token RETURNING 1)
    SELECT (SELECT count(*)::int FROM s) AS signup, (SELECT count(*)::int FROM i) AS reservation`, [input.signupId]);
  assert.deepEqual({ signup, reservation }, { signup: 1, reservation: 1 });
}

async function assertDurable(pool, input, installationId) {
  const id = stableUserId(input.signupId);
  const { rows: [row] } = await pool.query(`SELECT
    (SELECT status FROM pending_signups WHERE id=$1) AS status,
    (SELECT user_id FROM account_installations WHERE installation_id=$3) AS owner,
    (SELECT count(*)::int FROM auth_sessions WHERE user_id=$2) AS sessions,
    (SELECT count(*)::int FROM vaults WHERE user_id=$2) AS vaults,
    (SELECT count(*)::int FROM user_email_verifications WHERE user_id=$2) AS verified,
    (SELECT count(*)::int FROM users WHERE id=$2 AND provisional_id IS NULL) AS accounts`,
  [input.signupId, id, installationId]);
  assert.deepEqual(row, { status: 'ACTIVE', owner: id, sessions: 1, vaults: 1, verified: 1, accounts: 1 });
}

test('P4: muerte de un proceso después de CreateChannel conserva la concesión y la evidencia; el siguiente adopta el grupo', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { accounts } = openAccounts(pool);
    const installationId = 'install_activation_crash';
    const input = await verifiedSignup(accounts, 'activation-crash', installationId);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'u4b-signup-'));
    const groupFile = path.join(root, 'telegram-group.json');
    const worker = path.join(__dirname, 'signup-activation-postgres.worker.cjs');
    const run = crash => execute(process.execPath, [
      ...['no-dotenv.cjs', 'catalog-net-guard.cjs', 'pg-port-guard.cjs'].flatMap(file => ['--require', path.join(__dirname, 'helpers', file)]),
      worker, JSON.stringify({ input, groupFile, crash }),
    ], { timeout: 20_000 });
    try {
      await assert.rejects(run(true), { code: 82 });
      const before = await stateOf(pool, input);
      assert.equal(before.status, 'PROVISIONING');
      const id = stableUserId(input.signupId);
      assert.equal((await pool.query('SELECT 1 FROM vault_creations WHERE user_id=$1', [id])).rowCount, 1);
      assert.equal((await pool.query('SELECT 1 FROM vaults WHERE user_id=$1', [id])).rowCount, 0);
      let competingSends = 0;
      const paused = await activation(pool, { send() { competingSends++; throw new Error('envío duplicado'); } })(input);
      assert.equal(competingSends, 0);
      assert.equal(paused.status, 'PROVISIONING');
      assert.deepEqual(await stateOf(pool, input), before, 'la concesión vigente no cambia tras el reintento');
      await expireLease(pool, input);
      assert.deepEqual(JSON.parse((await run(false)).stdout), { status: 'ACTIVE', userId: id, sends: 0 });
      await assertDurable(pool, input, installationId);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

test('P4: otro dueño y una activación concurrente quedan cercados; una sola sesión después de un cierre confirmado', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { url } = runnerDatabase();
    const rivalPool = new Pool({ connectionString: url, ssl: false, max: 2 });
    const { accounts } = openAccounts(pool);
    const installationId = 'install_activation_race';
    const input = await verifiedSignup(accounts, 'activation-race', installationId);
    const installations = createIdentityInstallations({ pool });
    const reservation = { installationId, token: 'oauth:rival' };
    let sends = 0;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const activate = activation(pool, {
      async send() {
        sends++;
        entered.resolve();
        await release.promise;
        return { botApiChatId: -1009000002 };
      },
    });
    let first;
    try {
      assert.equal(await installations.reserve(reservation), 'reserved');
      await assert.rejects(activate(input), { code: 'INSTALLATION_CLAIM_BUSY' });
      assert.equal((await stateOf(pool, input)).status, 'VERIFIED');
      assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [stableUserId(input.signupId)])).rowCount, 0);
      assert.equal(sends, 0);
      assert.equal(await installations.release(reservation), true);
      first = activate(input);
      first.catch(entered.reject);
      await entered.promise;
      assert.equal((await activation(rivalPool, {
        send() { assert.fail('la activación concurrente no puede enviar'); },
      })(input)).status, 'PROVISIONING');
      assert.equal(sends, 1);
      release.resolve();
      assert.equal((await first).status, 'ACTIVE');
      assert.equal((await activation(rivalPool)(input)).status, 'ACTIVE');
      await assertDurable(pool, input, installationId);
      const rejected = await verifiedSignup(accounts, 'activation-conflict', installationId);
      await assert.rejects(activation(rivalPool)(rejected), { code: 'INSTALLATION_CONFLICT' });
      assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [stableUserId(rejected.signupId)])).rowCount, 0);
    } finally {
      release.resolve();
      await first?.catch(() => {});
      await rivalPool.end();
    }
  });
});


test('P4: recupera después de persistir el vault y después de confirmar ACTIVE sin repetir envío ni sesión', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    const { accounts } = openAccounts(pool);
    for (const [index, step] of ['afterAssign', 'afterFinish'].entries()) {
      const installation = `install_activation_step_${index}`;
      const input = await verifiedSignup(accounts, `activation-step-${index}`, installation);
      let sends = 0;
      const failure = new Error(`interrupción en ${step}`);
      let effect = false;
      const activate = activation(pool, {
        async send() { sends++; return { botApiChatId: -1009000010 - index }; },
        [step]() { effect = true; throw failure; },
      });
      if (step === 'afterAssign') {
        assert.equal((await activate(input)).status, 'PROVISIONING');
        assert.equal((await stateOf(pool, input)).status, 'PROVISIONING');
        const id = stableUserId(input.signupId);
        assert.equal((await pool.query('SELECT 1 FROM auth_sessions WHERE user_id=$1', [id])).rowCount, 0);
        await expireLease(pool, input);
      } else {
        await assert.rejects(activate(input), error => error === failure);
        assert.equal((await stateOf(pool, input)).status, 'ACTIVE');
      }
      assert.equal(effect, true);
      let repeats = 0;
      const retried = await activation(pool, { send() { repeats++; throw new Error('segundo envío'); } })(input);
      assert.equal(retried.status, 'ACTIVE');
      assert.equal(repeats, 0);
      assert.equal(sends, 1);
      await assertDurable(pool, input, installation);
    }
  });
});
