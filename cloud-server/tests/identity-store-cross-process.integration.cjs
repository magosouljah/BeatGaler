'use strict';

// M7.4d-d0 caracteriza dos Clouds de forma deliberada. El arnés con centinela
// omite la guarda d1 mediante una opción explícita del proceso de prueba.

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const test = require('node:test');
const { emailHash } = require('../email-verification-authority');
const { hashPassword } = require('../password-kdf');
const { COMPAT_STATE_KEY, replacePersistentSnapshot } = require('../postgres-control-plane-runtime');
const { login, password, seedAccount, sessionHashes, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

const invalidCredentials = 'Invalid email or password.';

test('X108: dos Cloud guardan instalaciones distintas de la misma cuenta sin perder cambios', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-installations', 9);
    const installationA = `${account.installation}_a`;
    const installationB = `${account.installation}_b`;
    // E3: PostgreSQL decide las instalaciones. Nadie usa ni cambia el estado heredado, aunque tenga un vínculo antiguo.
    const legacy = {
      beatTopics: { 'legacy-installation:beat': { topicId: 42 } },
      linkedAccounts: { [installationA]: { beatgalerAccountId: 'usr_legacy_owner' } },
    };
    await replacePersistentSnapshot(pool, legacy);
    const stored = async () => (await pool.query('SELECT payload, updated_at FROM runtime_compat_state WHERE state_key = $1', [COMPAT_STATE_KEY])).rows;
    const links = async () => (await pool.query(`SELECT installation_id, user_id, linked_at FROM account_installations
      WHERE user_id = $1 ORDER BY installation_id`, [account.id])).rows;
    const before = await stored();
    const a = await start('a');
    const b = await start('b');

    const [tokenA, tokenB] = await Promise.all([
      signIn(a, { ...account, installation: installationA }),
      signIn(b, { ...account, installation: installationB }),
    ]);
    const added = await links();
    assert.deepEqual(added.map(link => link.installation_id), [installationA, installationB], 'ambos vínculos simultáneos sobreviven');

    await Promise.all([
      a.post('logout', { beatgalerUserId: installationA }, tokenA),
      b.post('session', { beatgalerUserId: installationB }, tokenB),
    ]);
    const updated = await links();
    assert.deepEqual(updated.map(link => link.installation_id), [installationB]);
    assert.ok(updated[0].linked_at > added[1].linked_at);
    assert.deepEqual(await stored(), before);
    assert.deepEqual(before[0].payload, legacy);
  }, { characterizeMultipleClouds: true });
});

async function reauthenticate(cloud, token) {
  const { reauth_token: proof } = await cloud.post('reauth', { password }, token);
  assert.match(proof, /^reauth_/);
  return proof;
}

async function rejectsLogin(cloud, account, options = {}) {
  const result = await login(cloud, account, { ...options, status: 401 });
  assert.equal(result.error, invalidCredentials);
}

test('E2: tras cambiar la contraseña en B, A deja de emitir con la antigua (la coteja con PostgreSQL)', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-password', 1);
    await pool.query('INSERT INTO user_email_verifications(user_id,email_hash,verified_at) VALUES($1,$2,now())',
      [account.id, emailHash(account.email)]);
    const a = await start('a');
    const b = await start('b');
    const tokenB = await signIn(b, account);
    const proof = await reauthenticate(b, tokenB);
    const newPassword = 'cross-process-new-password';
    assert.equal((await b.post('password/change', {
      currentPassword: password, newPassword, reauthToken: proof,
    }, tokenB)).ok, true);

    await rejectsLogin(b, account);
    await signIn(b, account, { secret: newPassword });
    // La memoria de A conserva la clave antigua hasta reiniciar. `issue` la rechaza bajo el bloqueo del usuario y A aún
    // no conoce la nueva.
    await rejectsLogin(a, account, { secret: newPassword });
    const before = await sessionHashes(pool, account);
    await rejectsLogin(a, account);
    assert.deepEqual(await sessionHashes(pool, account), before);
    await a.stop();
    await signIn(await start('a'), account, { secret: newPassword });
  }, { characterizeMultipleClouds: true });
});

test('X87: el cambio de correo en B revoca la sesión en A y A rechaza ambos correos hasta reiniciar', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-email', 2);
    const email = 'cross-email-updated@example.test';
    const a = await start('a');
    const b = await start('b');
    const tokenA = await signIn(a, account);
    const tokenB = await signIn(b, account);
    assert.equal((await a.post('lifecycle/status', {}, tokenA)).email_verified, false);
    const proof = await reauthenticate(b, tokenB);
    await b.post('email/change/start', { email, reauthToken: proof }, tokenB, 202);
    const delivery = b.mail().find(message => message.kind === 'email_change_confirmation' && message.to === email);
    assert.match(delivery?.token, /^emc_/);
    const confirmed = await b.post('email/change/confirm', { token: delivery.token }, tokenB);
    assert.deepEqual(confirmed, { ok: true, email, sessions_revoked: true, old_email_notified: true });
    const newTokenB = await signIn(b, account, { email });
    assert.equal((await b.post('lifecycle/status', {}, newTokenB)).email_verified, true);

    assert.equal((await a.post('lifecycle/status', {}, tokenA, 401)).code, 'SESSION_INVALID');
    await rejectsLogin(a, account);
    await rejectsLogin(a, account, { email });
    await a.stop();
    const restarted = await start('a');
    await rejectsLogin(restarted, account);
    const newTokenA = await signIn(restarted, account, { email });
    assert.equal((await restarted.post('lifecycle/status', {}, newTokenA)).email_verified, true);
  }, { characterizeMultipleClouds: true });
});

test('X87: el borrado de cuenta en B revoca la sesión que A ya conocía', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-delete', 3);
    const a = await start('a');
    const b = await start('b');
    const tokenA = await signIn(a, account);
    const tokenB = await signIn(b, account);
    assert.equal((await a.post('lifecycle/status', {}, tokenA)).ok, true);
    const proof = await reauthenticate(b, tokenB);
    const deleted = await b.post('account/delete', { reauthToken: proof }, tokenB);
    assert.equal(deleted.deleted, true);

    assert.equal((await a.post('lifecycle/status', {}, tokenA, 401)).code, 'SESSION_INVALID');
    assert.deepEqual(await sessionHashes(pool, account), []);
  }, { characterizeMultipleClouds: true });
});

test('X87: una identidad insertada por SQL permanece invisible para A y B vivos', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const a = await start('a');
    const b = await start('b');
    const late = await seedAccount(pool, 'cross-sql-insert', 4);
    await rejectsLogin(a, late);
    await rejectsLogin(b, late);
    await a.stop();
    await signIn(await start('a'), late);
  }, { characterizeMultipleClouds: true });
});

test('E2: tras actualizar la contraseña por SQL, A y B no emiten con la anterior y aceptan la nueva al reiniciar', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-sql-update', 5);
    const a = await start('a');
    const b = await start('b');
    const newPassword = 'cross-process-sql-password';
    const salt = randomBytes(16).toString('hex');
    const { rowCount } = await pool.query('UPDATE users SET password_hash=$2,password_salt=$3 WHERE id=$1',
      [account.id, await hashPassword(newPassword, salt), salt]);
    assert.equal(rowCount, 1);

    for (const cloud of [a, b]) {
      await rejectsLogin(cloud, account, { secret: newPassword });
      await rejectsLogin(cloud, account);
    }
    assert.deepEqual(await sessionHashes(pool, account), []);
    await a.stop();
    const restarted = await start('a');
    await rejectsLogin(restarted, account);
    await signIn(restarted, account, { secret: newPassword });
  }, { characterizeMultipleClouds: true });
});

test('E2: A ve las sesiones de A y B al instante y tras reiniciar', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const account = await seedAccount(pool, 'cross-restart', 6);
    const a = await start('a');
    const b = await start('b');
    const tokenA = await signIn(a, account);
    const tokenB = await signIn(b, account);
    assert.equal((await a.post('lifecycle/status', {}, tokenA)).ok, true);
    assert.equal((await a.post('lifecycle/status', {}, tokenB)).ok, true);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(tokenA), sha256(tokenB)].sort());

    await a.stop();
    const restarted = await start('a');
    for (const token of [tokenA, tokenB]) {
      const resumed = await restarted.post('session', { beatgalerUserId: account.installation }, token);
      assert.equal(resumed.user.id, account.id);
    }
    assert.equal((await b.post('lifecycle/status', {}, tokenB)).ok, true);
  }, { characterizeMultipleClouds: true });
});
