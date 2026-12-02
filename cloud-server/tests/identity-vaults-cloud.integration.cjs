'use strict';

// E4c con PostgreSQL efímero y procesos reales de server.js (helpers/identity-clouds.cjs). Las barreras fijan el orden y
// son el Telegram común: cuentan cada CreateChannel y guardan los grupos que existen. Cada caso crea sus propios datos.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { unlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createNativeCli } = require('../catalog/native-cli');
const { RESERVATION_TTL_MS } = require('../identity-installations');
const { deterministicId } = require('../legacy-import-executor');
const { password, seedAccount, sessionHashes, sha256 } = require('./helpers/accounts-postgres.cjs');
const {
  abandon, json, login: loginTo, noneBorrowed, owner, row, seedWithoutVault, signIn, startOAuth, startSignup, until, usersWithEmail,
  withClouds,
} = require('./helpers/identity-clouds.cjs');

const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
const pendingText = 'A previous creation of this private storage has not been confirmed yet.';
let number = 600;

const login = (cloud, account) => loginTo(cloud, account, account.installation);
const seed = (pool, name) => seedWithoutVault(pool, name, number++);
// Todo lo que decide o prueba una creación.
const state = async (pool, { id }) => (await pool.query(`SELECT
  (SELECT telegram_chat_id FROM vaults WHERE user_id = $1) AS chat,
  (SELECT count(*)::int FROM vault_creations WHERE user_id = $1) AS attempts,
  (SELECT created_chat_id FROM vault_creations WHERE user_id = $1) AS evidence,
  (SELECT count(*)::int FROM auth_sessions WHERE user_id = $1) AS sessions`, [id])).rows[0];
const NOTHING = { chat: null, attempts: 0, evidence: null, sessions: 0 };
const PENDING = { ...NOTHING, attempts: 1 };

// Un proveedor ya vinculado: su OAuth entra en esta cuenta desde cualquier proceso. El puente admite nombres de hasta 20
// caracteres.
async function seedWithGoogle(pool, name) {
  const account = await seed(pool, name);
  await pool.query(`INSERT INTO provider_identities(id, user_id, provider, provider_subject, profile)
    VALUES ($1, $2, 'google', $3, $4::jsonb)`, [deterministicId('prv', account.id, 'google', name), account.id, name, JSON.stringify({ id: name })]);
  return account;
}

// Los procesos que tienen (`granted`) o esperan el cerrojo de esa alta.
const activationLock = async (pool, signup, granted) => (await pool.query(`SELECT l.pid
  FROM pg_locks AS l, (SELECT hashtextextended($1, 0) AS key) AS k
  WHERE l.locktype = 'advisory' AND l.granted = $2 AND l.objsubid = 1
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`,
[`signup-activation:${signup.credentials.signup_id}`, granted])).rows;
// PostgreSQL libera el cerrojo cuando termina la conexión que lo tiene. Además, el alta parece abandonada.
async function loseActivationLock(pool, signup) {
  const [{ pid }] = await activationLock(pool, signup, true);
  assert.deepEqual((await pool.query('SELECT pg_terminate_backend($1) AS ended', [pid])).rows, [{ ended: true }]);
  await looksAbandoned(pool, signup);
}
const looksAbandoned = (pool, signup) => pool.query("UPDATE pending_signups SET updated_at = now() - interval '1 hour' WHERE id = $1",
  [signup.credentials.signup_id]);

// Todo lo que ha pedido el cliente del alta, desde la primera sentencia de su renovación `number` (1: antes de la cuenta;
// 2: antes del grupo).
async function sinceRenewal(cloud, signup, number) {
  const steps = (await cloud.stats()).activations[signup.credentials.signup_id];
  const starts = steps.flatMap((step, index) => (step === 'renew lock' ? [index] : []));
  assert.ok(starts.length >= number, `faltan renovaciones: ${steps}`);
  return steps.slice(starts[number - 1]);
}

// Una petición que crea el vault de `account`. `refused` comprueba su respuesta si queda pendiente.
const entry = {
  login: (cloud, account) => login(cloud, account),
  oauth: async (cloud, account, installationId) => (await startOAuth(cloud, account.id.slice('usr_'.length), installationId)).callback(),
};
function assertPending(kind, response) {
  if (kind === 'oauth') {
    assert.equal(response.status, 400, response.text);
    assert.ok(response.text.includes(pendingText));
  } else {
    assert.equal(json(response, 503).code, 'AUTH_SERVICE_UNAVAILABLE');
    assert.deepEqual(response.cookies, []);
  }
}

// Espera la respuesta. Si antes sale otro CreateChannel, es una aserción fallida y no una petición detenida.
async function settles(barriers, account, request, sends = 1) {
  let done = false;
  const finished = request.finally(() => { done = true; });
  const watch = async () => {
    while (!done) {
      if (barriers.sentTo(account) > sends) assert.fail('salió otro CreateChannel');
      await delay(10);
    }
    return finished;
  };
  return Promise.race([finished, watch()]);
}

const cut = request => request.then(response => ({ response }), error => ({ error }));

test('dos procesos con la búsqueda vacía: solo uno envía; el otro falla como pendiente o devuelve ese mismo vault', { timeout: 300_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const pairs = [['login', 'login'], ['login', 'oauth'], ['oauth', 'login'], ['oauth', 'oauth']];
    const cases = [];
    for (const [first, second] of pairs) {
      for (const loser of ['pending', 'assigned']) {
        // El segundo caso también cambia qué proceso gana.
        cases.push({ first, second, loser, account: await seedWithGoogle(pool, `race-${cases.length}`) });
      }
    }
    const [a, b] = [await cloud('race-a'), await cloud('race-b')];
    for (const { first, second, loser, account } of cases) {
      const label = `${first}+${second} ${loser}`;
      const [winnerCloud, loserCloud] = loser === 'pending' ? [a, b] : [b, a];
      const searched = barriers.hold(`searched:${account.id}`);
      const sending = barriers.hold(`telegram:${account.id}`);
      const winner = entry[first](winnerCloud, account, `${account.id}-first`);
      await searched.reach(winner);
      const other = entry[second](loserCloud, account, `${account.id}-second`);
      await searched.reach([winner, other], 2);
      searched.answerFirst('go');
      await sending.reach([winner, other]);
      assert.deepEqual(await state(pool, account), PENDING, `${label}: el intento está confirmado antes de enviar`);
      if (loser === 'pending') {
        searched.release();
        assertPending(second, await settles(barriers, account, other));
        assert.deepEqual(await state(pool, account), PENDING, `${label}: el perdedor no toca el intento`);
        sending.release();
        assert.equal((await winner).status, 200, label);
      } else {
        sending.release();
        assert.equal((await winner).status, 200, label);
        // Su búsqueda vacía ya es antigua: `begin` ve el vault nuevo.
        searched.release();
        assert.equal((await other).status, 200, label);
      }
      const chat = barriers.groups.get(account.id);
      const final = await state(pool, account);
      assert.deepEqual([final.chat, final.attempts, final.evidence], [chat, 1, chat], label);
      // Después, cualquiera de los dos solo lee.
      for (const process of [a, b]) assert.equal(json(await login(process, account)).user.storage_ready, true);
      assert.equal(barriers.sentTo(account), 1, label);
    }
    for (const process of [a, b]) await noneBorrowed(process);
  });
});

test('caída en cada paso: nunca sale un segundo CreateChannel tras un resultado incierto', { timeout: 420_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const steps = [
      // paso, intento que queda, envíos antes de la caída, hay grupo
      ['searched', 0, 0, false], ['commit:begin', 0, 0, false], ['authorized', 1, 0, false],
      ['telegram', 1, 1, false], ['created', 1, 1, true], ['commit:assign', 1, 1, true],
    ];
    const accounts = new Map();
    for (const [step] of steps) accounts.set(step, await seed(pool, `crash-${step.replace(':', '-')}`));
    const survivor = await cloud('crash-survivor');
    for (const [step, attempts, sends, group] of steps) {
      const account = accounts.get(step);
      const crashed = await cloud(`crash-${step.replace(':', '-')}`);
      const paused = barriers.hold(step.startsWith('commit') ? step : `${step}:${account.id}`);
      const request = cut(login(crashed, account));
      await Promise.race([paused.arrived, request.then(({ response }) => assert.fail(`${step}: respondió antes (${response?.text})`))]);
      await crashed.stop();
      assert.ok((await request).error, `${step}: la petición no llegó a responder`);
      paused.release();
      // Con un COMMIT sin enviar, PostgreSQL revierte y suelta al usuario al cerrarse la conexión.
      await until(async () => (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND application_name = 'beatgaler-cloud' AND state LIKE 'idle in transaction%'`)).rowCount === 0, `${step}: transacción abierta`);
      assert.deepEqual(await state(pool, account), { ...NOTHING, attempts }, step);
      assert.equal(await row(pool, account.installation), null, `${step}: sin vínculo`);
      assert.deepEqual([barriers.sentTo(account), barriers.groups.has(account.id)], [sends, group], step);

      // El otro proceso y uno reiniciado deciden con PostgreSQL y la búsqueda.
      if (attempts && !group) {
        for (let i = 0; i < 2; i++) assertPending('login', await settles(barriers, account, login(survivor, account), sends));
        assert.deepEqual(await state(pool, account), PENDING, `${step}: el intento no caduca ni se borra`);
        assert.equal(barriers.sentTo(account), sends, step);
        barriers.groups.set(account.id, `-10019990000${number++}`);
      }
      assert.equal(json(await login(survivor, account)).user.storage_ready, true, step);
      const final = await state(pool, account);
      const chat = barriers.groups.get(account.id);
      assert.deepEqual(final, { chat, attempts: 1, evidence: attempts ? null : chat, sessions: 1 }, step);
      assert.equal(barriers.sentTo(account), attempts ? sends : 1, step);
      assert.equal(await owner(pool, account.installation), account.id);
    }
    const restarted = await cloud('crash-restarted');
    for (const account of accounts.values()) {
      const before = barriers.sentTo(account);
      json(await login(restarted, account));
      assert.equal(barriers.sentTo(account), before, 'tras reiniciar, solo lee');
    }
  });
});

test('acuses perdidos, rechazos y respuestas perdidas por HTTP: como máximo un envío por intento', { timeout: 300_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const names = ['begin-applied', 'begin-unapplied', 'assign-applied', 'assign-unapplied', 'cancel-unapplied', 'cancel-applied',
      'rejected', 'uncertain', 'response'];
    const accounts = {};
    for (const name of names) accounts[name] = await seed(pool, `ack-${name}`);
    const [a, b] = [await cloud('ack-a'), await cloud('ack-b')];
    // Pierde el acuse de ese COMMIT con `answer`. `telegram`, si se indica, es la respuesta al envío.
    const lose = async (account, command, answer, telegram) => {
      const sending = telegram && barriers.hold(`telegram:${account.id}`);
      const committing = barriers.hold(`commit:${command}`);
      const request = login(a, account);
      if (sending) {
        await sending.reach(request);
        sending.release(telegram);
      }
      await committing.reach(request);
      committing.release(answer);
      return request;
    };
    const done = async (account, sends) => {
      const chat = barriers.groups.get(account.id);
      assert.deepEqual(await state(pool, account), { chat, attempts: 1, evidence: chat, sessions: 1 });
      assert.equal(barriers.sentTo(account), sends);
    };

    // Un rechazo definitivo cancela su intento.
    const refusing = barriers.hold(`telegram:${accounts.rejected.id}`);
    const rejection = login(a, accounts.rejected);
    await refusing.reach(rejection);
    refusing.release('rejected');
    assert.equal((await rejection).status, 503);
    assert.deepEqual(await state(pool, accounts.rejected), NOTHING, 'rejected: el intento rechazado se cancela');
    assert.equal(barriers.sentTo(accounts.rejected), 1);

    // begin: aplicado, el testigo lo acredita y envía. Sin aplicar, no envía y la petición siguiente empieza de nuevo.
    json(await lose(accounts['begin-applied'], 'begin', 'lost-applied'));
    await done(accounts['begin-applied'], 1);
    const refused = await lose(accounts['begin-unapplied'], 'begin', 'lost-unapplied');
    assert.equal(json(refused, 503).code, unavailable);
    assert.deepEqual(refused.cookies, []);
    assert.deepEqual(await state(pool, accounts['begin-unapplied']), NOTHING);
    assert.equal(barriers.sentTo(accounts['begin-unapplied']), 0);
    json(await login(b, accounts['begin-unapplied']));
    await done(accounts['begin-unapplied'], 1);

    // assign: con o sin aplicar, la misma petición guarda ese mismo grupo.
    for (const name of ['assign-applied', 'assign-unapplied']) {
      json(await lose(accounts[name], 'assign', name.replace('assign', 'lost')));
      await done(accounts[name], 1);
    }

    // Tras un rechazo definitivo, cancel se repite hasta confirmarse. Después otro proceso puede crear.
    for (const name of ['cancel-unapplied', 'cancel-applied']) {
      const response = await lose(accounts[name], 'cancel', name.replace('cancel', 'lost'), 'rejected');
      assert.equal(response.status, 503);
      assert.deepEqual(await state(pool, accounts[name]), NOTHING, `${name}: el intento rechazado se cancela`);
      json(await login(b, accounts[name]));
      await done(accounts[name], 2);
    }

    // Un fallo genérico al enviar es incierto, aunque Telegram no cree nada. Una respuesta perdida, también.
    for (const [name, step] of [['uncertain', 'telegram'], ['response', 'created']]) {
      const account = accounts[name];
      const paused = barriers.hold(`${step}:${account.id}`);
      const request = login(a, account);
      await paused.reach(request);
      paused.release('fail');
      assert.equal((await request).status, 503);
      assert.deepEqual(await state(pool, account), PENDING, `${name}: un envío incierto conserva su intento`);
      if (name === 'uncertain') {
        for (const process of [a, b]) assertPending('login', await settles(barriers, account, login(process, account)));
        barriers.groups.set(account.id, `-10019980000${number++}`);
      }
      json(await login(b, account));
      const chat = barriers.groups.get(account.id);
      assert.deepEqual(await state(pool, account), { chat, attempts: 1, evidence: null, sessions: 1 });
      assert.equal(barriers.sentTo(account), 1, name);
    }
  });
});

test('P2 con el pool lleno: vence el plazo, MASTER se cierra, begin confirma después y solo entonces se cancela', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seed(pool, 'deadline');
    const busy = [await seedAccount(pool, 'deadline-busy-1', number++), await seedAccount(pool, 'deadline-busy-2', number++)];
    const a = await cloud('deadline-a', { poolMax: 2, env: { FIXTURE_CALLBACK_MS: '200' } });
    const b = await cloud('deadline-b');
    const searched = barriers.hold(`searched:${account.id}`);
    const sealed = barriers.hold(`sealed:${account.id}`);
    const ended = barriers.hold(`master-ended:${account.id}`);
    const request = login(a, account);
    await searched.reach(request);
    // Dos logins retienen los dos clientes en su COMMIT. `begin` tiene que esperar a uno.
    const committing = barriers.hold('commit:issue');
    const others = busy.map(other => login(a, other));
    await committing.reach(others, 2);
    assert.equal((await a.stats()).borrowed, 2);
    const beginning = barriers.hold('commit:begin');
    const cancelling = barriers.hold('commit:cancel');
    searched.release();
    await sealed.reach(request);
    assert.ok((await a.stats()).waiting >= 1, 'begin sigue esperando un cliente');
    assert.deepEqual(await state(pool, account), NOTHING);
    // MASTER ha terminado y el login ya ha podido reaccionar. Mientras `begin` siga en curso, nadie entra en `cancel`,
    // tanto si espera un cliente como si está en su COMMIT.
    const early = 'cancel empezó antes de que terminara begin';
    sealed.release();
    await ended.reach(request);
    assert.equal((await a.stats()).cancels, 0, early);
    ended.release();
    committing.release();
    for (const response of await Promise.all(others)) json(response);
    await beginning.reach(request);
    json(await login(b, busy[0])); // El otro proceso y las demás cuentas siguen funcionando.
    assert.equal((await a.stats()).cancels, 0, early);
    beginning.release();
    await cancelling.reach(request);
    assert.equal((await a.stats()).cancels, 1);
    assert.equal((await state(pool, account)).attempts, 1, 'begin confirmó antes');
    cancelling.release();
    assert.equal((await request).status, 503);
    assert.deepEqual(await state(pool, account), NOTHING);
    assert.equal(barriers.sentTo(account), 0);
    await noneBorrowed(a);
    json(await login(b, account));
    assert.equal(barriers.sentTo(account), 1);
  });
});

test('el borrado desde otro proceso durante Telegram: evidencia sin vault ni sesión; cerrar HTTP no pierde el grupo', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'vault-delete', number++);
    const closed = await seed(pool, 'vault-closed');
    const [a, b] = [await cloud('vault-delete-a'), await cloud('vault-delete-b')];
    const token = await signIn(b, account, 'vault-delete-session');
    const { reauth_token: reauthToken } = json(await b.call('POST', '/auth/reauth', { token, body: { password } }));
    await pool.query('DELETE FROM vaults WHERE user_id = $1', [account.id]);
    let sending = barriers.hold(`telegram:${account.id}`);
    const request = login(a, account);
    await sending.reach(request);
    assert.equal(json(await b.call('POST', '/auth/account/delete', { token, body: { reauthToken } })).deleted, true);
    sending.release();
    const refused = await request;
    assert.equal(json(refused, 401).error, 'Invalid email or password.');
    assert.deepEqual(refused.cookies, []);
    const chat = barriers.groups.get(account.id);
    assert.ok(chat);
    assert.deepEqual(await state(pool, account), { chat: null, attempts: 1, evidence: chat, sessions: 0 });
    assert.equal(json(await login(a, account), 401).error, 'Invalid email or password.');
    assert.equal(barriers.sentTo(account), 1);

    // El cliente se va durante el envío: el vault se guarda, pero no se crea ninguna sesión ni vínculo.
    sending = barriers.hold(`telegram:${closed.id}`);
    await abandon(a, sending, ({ signal }) => a.call('POST', '/auth/login', {
      signal, body: { email: closed.email, password, beatgalerUserId: closed.installation },
    }));
    sending.release();
    await until(async () => (await state(pool, closed)).chat, 'el grupo creado no se guardó');
    const saved = barriers.groups.get(closed.id);
    assert.deepEqual(await state(pool, closed), { chat: saved, attempts: 1, evidence: saved, sessions: 0 });
    json(await login(b, closed));
    assert.equal(barriers.sentTo(closed), 1);
    assert.equal(await owner(pool, closed.installation), closed.id);
  });
});

test('OAuth pierde su reserva mientras un login espera en el mismo proceso: solo falla OAuth, con un solo envío', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedWithGoogle(pool, 'shared-wait');
    const rival = await seedAccount(pool, 'shared-rival', number++);
    const [a, b] = [await cloud('shared-a'), await cloud('shared-b')];
    const flow = await startOAuth(a, 'shared-wait', 'shared-installation');
    const searched = barriers.hold(`searched:${account.id}`);
    const callback = flow.callback();
    await searched.reach(callback);
    const kdf = barriers.hold(`kdf:${account.id}`);
    const waiting = login(a, account);
    await kdf.reach(waiting);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'shared-installation'");
    await signIn(b, rival, 'shared-installation');
    const reading = barriers.hold(`vault-read:${account.id}`);
    kdf.release();
    await reading.reach(waiting);
    reading.release();
    // El login ya leyó «sin vault» y espera al mismo cliente de MASTER. Su búsqueda empieza cuando termina la de OAuth.
    const second = barriers.hold(`search:${account.id}`);
    await noneBorrowed(a);
    searched.release();
    await second.reach(waiting);
    const refused = await callback;
    assert.equal(refused.status, 403, refused.text);
    assert.deepEqual(await state(pool, account), NOTHING, 'la renovación fallida no deja intento');
    second.release();
    assert.equal(json(await waiting).user.storage_ready, true);
    assert.equal(barriers.sentTo(account), 1);
    assert.equal(await owner(pool, 'shared-installation'), rival.id);
  });
});

test('dos altas de la misma cuenta: la que pierde su cerrojo en el envío no permite otro; la siguiente termina', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const [a, b] = [await cloud('signup-a'), await cloud('signup-b')];
    const signup = await startSignup(a, 'vault-signup', 'vault-signup');
    const account = { id: signup.userId };
    const sending = barriers.hold(`telegram:${signup.userId}`);
    const first = signup.verify();
    await sending.reach(first);
    await loseActivationLock(pool, signup);
    const status = () => b.call('POST', '/auth/signup/status', { body: signup.credentials });
    // B tiene el cerrojo, pero ni él ni el ledger autorizan otro grupo. No espera a nada que tenga A.
    assertPending('signup', await settles(barriers, account, status()));
    assert.equal(await signup.state(pool), 'RETRYABLE');
    assert.deepEqual(await state(pool, account), PENDING);
    sending.release();
    assert.ok((await first).status >= 500, 'A perdió su cerrojo');
    const chat = barriers.groups.get(account.id);
    await until(async () => (await state(pool, account)).chat, 'A no guardó el grupo que creó');
    assert.equal(json(await status()).status, 'ACTIVE');
    assert.deepEqual(await state(pool, account), { chat, attempts: 1, evidence: chat, sessions: 1 });
    assert.equal(barriers.sentTo(account), 1);
    assert.equal(await owner(pool, 'vault-signup'), signup.userId);
    await noneBorrowed(a);
    await noneBorrowed(b);
  });
});

test('un alta que pierde su cerrojo durante la autorización no prolonga la reserva ni crea; la otra termina', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const [a, b] = [await cloud('authorize-a'), await cloud('authorize-b')];
    const signup = await startSignup(a, 'authorize-signup', 'authorize-signup');
    const account = { id: signup.userId };
    const searched = barriers.hold(`searched:${account.id}`);
    const first = signup.verify();
    await searched.reach(first);
    // A está renovando: su transacción ha empezado, pero aún no ha bloqueado la reserva.
    const renewing = barriers.hold('renew-lock:authorize-signup');
    searched.release();
    await renewing.reach(first);
    await loseActivationLock(pool, signup);
    // B obtiene el cerrojo, vuelve a reservar con el mismo token y se detiene antes de buscar.
    const searching = barriers.hold(`search:${account.id}`);
    const second = b.call('POST', '/auth/signup/status', { body: signup.credentials });
    await searching.reach(second);
    const reservation = async () => (await pool.query(`SELECT reserved_by, reserved_until::text AS until
      FROM account_installations WHERE installation_id = 'authorize-signup'`)).rows;
    const before = await reservation();
    assert.equal(before[0]?.reserved_by, signup.token);
    renewing.release();
    assert.ok((await first).status >= 500);
    assert.deepEqual(await reservation(), before, 'A no prolonga la reserva de B');
    assert.equal(await signup.state(pool), 'PROVISIONING', 'A no cambia el estado de B');
    assert.deepEqual([await state(pool, account), barriers.sentTo(account)], [NOTHING, 0]);
    searching.release();
    assert.equal(json(await second).status, 'ACTIVE');
    assert.equal(barriers.sentTo(account), 1);
    assert.equal(await owner(pool, 'authorize-signup'), signup.userId);
    await noneBorrowed(a);
    await noneBorrowed(b);
  });
});

test('si vence el plazo con la renovación en curso, el alta conserva su cerrojo hasta que termina', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const a = await cloud('abandoned-a', { env: { FIXTURE_CALLBACK_MS: '200' } });
    const b = await cloud('abandoned-b');
    const signup = await startSignup(a, 'abandoned-signup', 'abandoned-signup');
    const account = { id: signup.userId };
    const searched = barriers.hold(`searched:${account.id}`);
    const ended = barriers.hold(`master-ended:${account.id}`);
    const first = signup.verify();
    await searched.reach(first);
    const renewing = barriers.hold('renew-lock:abandoned-signup');
    searched.release();
    await renewing.reach(first);
    // MASTER terminó y el alta ya ha podido reaccionar. Mientras la renovación siga en curso, su cliente no pide nada más:
    // ni el ledger, ni el estado, ni ROLLBACK, ni liberar la reserva, el cerrojo o el propio cliente.
    const early = 'el alta usó su cliente con la renovación en curso';
    // If the signup answers before MASTER ends, it stopped waiting for its renewal: it already rolled back and unlocked.
    await ended.reach(first).catch(error => {
      if (/respondió antes/.test(error?.message)) assert.fail(`${early}: ${error.message}`);
      throw error;
    });
    assert.deepEqual(await sinceRenewal(a, signup, 2), ['renew lock'], early);
    assert.equal((await activationLock(pool, signup, true)).length, 1);
    ended.release();
    await noneBorrowed(b);
    assert.deepEqual(await sinceRenewal(a, signup, 2), ['renew lock'], early);
    renewing.release();
    assert.equal((await first).status, 503);
    const steps = await sinceRenewal(a, signup, 2);
    assert.deepEqual([...steps.slice(0, 3), ...steps.slice(-2)], ['renew lock', 'renew', 'COMMIT', 'unlock', 'released']);
    for (const step of ['ledger', 'ROLLBACK', 'state', 'release reservation']) assert.ok(steps.includes(step), step);
    assert.equal(json(await b.call('POST', '/auth/signup/status', { body: signup.credentials })).status, 'ACTIVE');
    assert.equal(barriers.sentTo(account), 1);
    assert.equal(await owner(pool, 'abandoned-signup'), signup.userId);
    await noneBorrowed(a);
    await noneBorrowed(b);
  });
});

test('una renovación en duda cierra una vez el cliente del alta, sin más SQL, antes de la cuenta y antes del grupo', { timeout: 420_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const staleMs = 90_000;
    const ttlSeconds = Math.min(RESERVATION_TTL_MS, staleMs) / 1000;
    const [a, b] = [await cloud('doubt-a', { env: { BEATGALER_SIGNUP_ACTIVATION_STALE_MS: String(staleMs) } }), await cloud('doubt-b')];
    const pgTime = async () => (await pool.query('SELECT extract(epoch FROM clock_timestamp())::float8 AS ts')).rows[0].ts;
    const expiry = async name => (await pool.query(`SELECT extract(epoch FROM reserved_until)::float8 AS until
      FROM account_installations WHERE installation_id = $1`, [name])).rows[0]?.until ?? null;
    const renewalSteps = new Set(['BEGIN', 'timeouts', 'renew lock', 'renew', 'COMMIT', 'ROLLBACK']);
    let index = 0;
    for (const at of ['account', 'group']) {
      const number = at === 'account' ? 1 : 2;
      for (const [fault, steps] of [
        ['held', ['renew lock', 'discarded']], ['lost-applied', ['renew lock', 'renew', 'COMMIT', 'discarded']],
        ['lost-unapplied', ['renew lock', 'renew', 'COMMIT', 'discarded']], ['lost-rollback', ['renew lock', 'ROLLBACK', 'discarded']],
        ['rejected', null], ['deadlock', null],
      ]) {
        const label = `${at} ${fault}`;
        const name = `doubt-${index++}`;
        const signup = await startSignup(a, name, name);
        const account = { id: signup.userId };
        const searched = at === 'group' && barriers.hold(`searched:${account.id}`);
        let renewing = searched || barriers.hold(`renew-lock:${name}`);
        const first = signup.verify();
        await renewing.reach(first);
        if (searched) {
          renewing = barriers.hold(`renew-lock:${name}`);
          searched.release();
          await renewing.reach(first);
        }
        const before = await expiry(name);
        assert.ok(Number.isFinite(before), `${label}: existe un vencimiento inicial`);
        const earliest = fault === 'lost-applied' ? await pgTime() : null;
        let latest = null;
        const committing = /applied|rejected/.test(fault) && barriers.hold('commit:renew');
        if (committing) {
          renewing.release();
          await committing.reach(first);
          // The UPDATE already set the expiry. Sample PG before letting the COMMIT finish.
          if (fault === 'lost-applied') latest = await pgTime();
          committing.release(fault);
        } else if (fault !== 'held') renewing.release(fault);
        const response = await first;
        // Con `held`, la barrera sigue cerrada hasta después de esta comprobación.
        const sent = await sinceRenewal(a, signup, number);
        const ends = sent.filter(step => step === 'discarded' || step === 'released');
        if (steps) assert.deepEqual(sent, steps, `${label}: un solo cierre y nada más`);
        else assert.deepEqual([ends, sent.at(-1)], [['released'], 'released'], `${label}: el cliente sirve y se libera una vez`);
        if (fault === 'rejected') assert.deepEqual(sent.slice(0, 4), ['renew lock', 'renew', 'COMMIT', 'ROLLBACK'], label);
        const lastLock = async () => (await a.stats()).renewalLocks?.[name]?.at(-1);
        if (fault === 'held') {
          assert.deepEqual(await lastLock(), { sent: false, finished: false }, `${label}: la consulta original sigue retenida`);
        }
        renewing.release();
        if (fault === 'held') {
          await until(async () => (await lastLock())?.finished, `${label}: no terminó la consulta retenida`);
          assert.deepEqual(await lastLock(), { sent: false, finished: true }, `${label}: la consulta retenida terminó sin llegar al driver`);
          assert.deepEqual(await sinceRenewal(a, signup, number), steps, `${label}: un solo cierre y nada más tras el acuse`);
        }
        if (fault === 'deadlock') {
          // Después de la renovación inyectada, solo el caso account tiene la renovación normal del grupo.
          const expected = ['renew lock', 'ROLLBACK', 'BEGIN', 'timeouts', 'renew lock', 'renew', 'COMMIT'];
          if (at === 'account') expected.push('BEGIN', 'timeouts', 'renew lock', 'renew', 'COMMIT');
          assert.deepEqual(sent.filter(step => renewalSteps.has(step)), expected,
            `${label}: 40P01 se reintenta con el mismo cliente`);
          assert.equal(json(response).status, 'ACTIVE', label);
        } else {
          assert.equal(response.status, 503, label);
          await until(async () => (await activationLock(pool, signup, true)).length === 0, `${label}: conserva el cerrojo`);
          assert.equal(await signup.state(pool), steps ? 'PROVISIONING' : 'RETRYABLE', label);
          assert.equal((await row(pool, name))?.reserved_by ?? null, steps ? signup.token : null, label);
          // PG ya cerró esa conexión. El vencimiento solo cambia si el COMMIT se aplicó.
          const after = await expiry(name);
          if (fault === 'lost-applied') {
            assert.ok(Number.isFinite(after) && after > before && after >= earliest + ttlSeconds && after <= latest + ttlSeconds,
              `${label}: el COMMIT aplicado prolonga la reserva dentro del TTL (${after} vs ${earliest + ttlSeconds}–${latest + ttlSeconds})`);
          } else assert.equal(after, steps ? before : null, `${label}: sin COMMIT, el vencimiento no cambia`);
          assert.deepEqual([await state(pool, account), barriers.sentTo(account)], [NOTHING, 0], label);
          assert.equal((await usersWithEmail(pool, signup.email)).length, at === 'group' ? 1 : 0, label);
          // Otra alta puede continuar en el mismo proceso, y la siguiente ejecución de esta termina en otro.
          const other = await startSignup(a, `${name}-other`, `${name}-other`);
          assert.equal(json(await other.verify()).status, 'ACTIVE', label);
          if (steps) assert.deepEqual(await sinceRenewal(a, signup, number), steps, `${label}: nada más después del cierre`);
          await looksAbandoned(pool, signup);
          assert.equal(json(await b.call('POST', '/auth/signup/status', { body: signup.credentials })).status, 'ACTIVE', label);
        }
        assert.equal(barriers.sentTo(account), 1, label);
        assert.equal(await owner(pool, name), signup.userId, label);
        for (const process of [a, b]) await noneBorrowed(process);
      }
    }
  });
});

test('creación cerrada en el arranque: entra quien tiene vault o grupo; nadie crea ni guarda un intento', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const existing = await seedAccount(pool, 'closed-existing', number++);
    const found = await seed(pool, 'closed-found');
    const none = await seed(pool, 'closed-none');
    barriers.groups.set(found.id, `-10019970000${number++}`);
    for (const value of ['', 'closed', 'true']) {
      const a = await cloud(`closed-${value || 'default'}`, { env: { BEATGALER_VAULT_CREATION: value } });
      for (const account of [existing, found]) assert.equal(json(await login(a, account)).user.storage_ready, true);
      const refused = await login(a, none);
      assert.equal(json(refused, 503).code, 'AUTH_SERVICE_UNAVAILABLE');
      assert.deepEqual(await state(pool, none), NOTHING);
      assert.deepEqual([barriers.sentTo(none), barriers.sentTo(found)], [0, 0]);
      assert.equal((await state(pool, found)).attempts, 0);
      await a.stop();
    }
    json(await login(await cloud('closed-open'), none));
    assert.equal(barriers.sentTo(none), 1);
  });
});

test('pool real con max=10: 10 y 12 logins y OAuth en cada espera de MASTER no retienen clientes', { timeout: 300_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const bystander = await seedAccount(pool, 'vault-bystander', number++);
    const waits = [];
    for (const count of [10, 12]) {
      for (const step of ['search', 'telegram']) {
        const accounts = [];
        for (let i = 0; i < count; i++) accounts.push(await seedWithGoogle(pool, `vp-${step}-${count}-${i}`));
        waits.push({ step, count, prefix: `${step}:usr_vp-${step}-${count}-`, accounts });
      }
    }
    const a = await cloud('vault-pool', { poolMax: 10 });
    assert.equal((await a.stats()).max, 10);
    for (const { step, count, prefix, accounts } of waits) {
      const paused = barriers.hold(prefix);
      // La mitad entra con su contraseña y la otra mitad, con su proveedor.
      const pending = accounts.map((account, i) => entry[i % 2 ? 'oauth' : 'login'](a, account, `${account.id}-oauth`));
      await paused.reach(pending, count);
      await noneBorrowed(a);
      assert.equal((await a.stats()).waiting, 0, `${step} ${count}`);
      const token = await signIn(a, bystander, 'vault-bystander');
      json(await a.call('POST', '/auth/sessions', { token }));
      assert.equal(json(await a.call('POST', '/auth/account', { token })).user.storage_ready, true);
      json(await a.call('POST', '/auth/logout', { token }));
      await noneBorrowed(a);
      paused.release();
      for (const response of await Promise.all(pending)) assert.equal(response.status, 200, response.text);
      for (const account of accounts) assert.equal(barriers.sentTo(account), 1);
    }
  });
});

// Activa la base descartable y escribe auditoría permanente: se ejecuta el último.
test('rebind-chat gana a una adopción y a un guardado con datos antiguos; las cuarentenas abiertas no cambian', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const subject = 'vault-rebind';
    const quarantined = await seedAccount(pool, 'vault-quarantined', number++);
    await pool.query(`INSERT INTO control_plane_flush_quarantine(user_id, field, value_sha256)
      VALUES ($1, 'telegram_chat_id', $2)`, [quarantined.id, sha256('conflicting chat')]);
    const quarantine = async () => (await pool.query('SELECT * FROM control_plane_flush_quarantine WHERE user_id = $1', [quarantined.id])).rows;
    const open = await quarantine();
    const [a, b] = [await cloud('rebind-a'), await cloud('rebind-b')];
    const created = await startOAuth(a, subject, 'rebind-installation');
    assert.equal((await created.callback()).status, 200);
    const { token } = json(await created.poll());
    const [account] = await usersWithEmail(pool, created.email);
    const fromChat = barriers.groups.get(account.id);
    const toChat = `-10019960000${number++}`;
    const status = cloudProcess => cloudProcess.call('GET', '/telegram/connect/status', { token });
    assert.equal(json(await status(a)).storage_chat_id, fromChat);

    // El flujo ya adoptó la identidad de PostgreSQL. Su guardado se detiene justo antes del COMMIT.
    const again = await startOAuth(a, subject, 'rebind-installation');
    const saving = barriers.hold('commit:provider');
    const callback = again.callback();
    await saving.reach(callback);
    const environmentId = `vault-${randomUUID().slice(0, 8)}`;
    await pool.query(`INSERT INTO catalog_native_activation
      (environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ($1, $1, '["Bot20"]', 'FRESH_BOTS', $2, '[]')`, [environmentId, 'b'.repeat(64)]);
    const { rows: [{ id: vaultId }] } = await pool.query('SELECT id FROM vaults WHERE user_id = $1', [account.id]);
    const manifest = join(tmpdir(), `vault-cloud-rebind-${randomUUID()}.json`);
    await writeFile(manifest, JSON.stringify({
      environment_id: environmentId, user_id: account.id, vault_id: vaultId, from_chat_id: fromChat, to_chat_id: toChat,
      approval_ref: 'vault-cloud-test',
    }), { flag: 'wx' });
    try {
      const { exitCode, result } = await createNativeCli({ pool }).run(['rebind-chat', '--manifest', manifest, '--apply']);
      assert.deepEqual([exitCode, result.outcome], [0, 'REBOUND']);
    } finally {
      await unlink(manifest);
    }
    saving.release();
    assert.equal((await callback).status, 200);
    json(await again.poll());

    // Otro guardado completo tampoco lo devuelve. Todos los lectores ven el chat nuevo al instante.
    json(await a.call('POST', '/auth/mfa/setup', { token }));
    const moved = json(await status(a));
    assert.deepEqual([moved.storage_chat_id, moved.telegram_user_id, moved.storage_ready], [toChat, toChat, true]);
    assert.equal(json(await login(b, quarantined)).user.storage_ready, true);
    await a.stop();
    assert.equal(json(await status(await cloud('rebind-restarted'))).storage_chat_id, toChat);
    const { rows: [vault] } = await pool.query('SELECT id, telegram_chat_id FROM vaults WHERE user_id = $1', [account.id]);
    assert.deepEqual(vault, { id: vaultId, telegram_chat_id: toChat });
    assert.equal(barriers.sentTo(account), 1);
    assert.deepEqual(await quarantine(), open);
    assert.ok((await sessionHashes(pool, account)).includes(sha256(token)));
  });
});
