'use strict';

// E5 · P1 con PostgreSQL efímero: H1, H2, H4, H6 y H7 y los cerrojos asesores de §3.2 tal como ocurren HOY, con server.js real
// y barreras (sin esperas fijas). Los cerrojos se observan en pg_locks y pg_stat_activity (solo lectura).
// Cada aserción que P10 debe invertir lleva «P10 INVIERTE (§…)». H8, H9, H10 y H11 quedan declarados en
// account-e5-characterization.test.cjs. Solo con scripts/run-cloud-tests.mjs --integration y su centinela.
//
// El mismo archivo es el proceso del Cloud cuando recibe --e5-worker: añade dos barreras a las del arnés
// (helpers/identity-installations.worker.cjs) y después carga ese worker, que arranca server.js.
//   hash:<clave>          después de derivar la clave nueva (cambio de clave y reset)
//   revoke-read:<usuario> después de leer las sesiones que el reset va a revocar
if (process.argv.includes('--e5-worker')) {
  const http = require('node:http');
  const { Pool } = require('pg');
  const port = Number(process.argv.find(arg => arg.startsWith('--barrier=')).slice('--barrier='.length));
  const barrier = name => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: `/${encodeURIComponent(name)}`, agent: false }, res => {
      res.resume();
      res.on('end', resolve);
      res.on('error', reject);
    }).on('error', reject);
  });
  const kdf = require('../password-kdf');
  const { hashPassword } = kdf;
  kdf.hashPassword = async (password, salt) => {
    const hash = await hashPassword(password, salt);
    await barrier(`hash:${password}`);
    return hash;
  };
  const { query } = Pool.prototype;
  Pool.prototype.query = function revocationRead(text, values, ...rest) {
    const result = query.call(this, text, values, ...rest);
    if (text !== 'SELECT session_key_hash FROM auth_sessions WHERE user_id=$1') return result;
    return result.then(async value => { await barrier(`revoke-read:${values[0]}`); return value; });
  };
  require('./helpers/identity-installations.worker.cjs');
  return;
}

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { markVerifiedEmail } = require('../email-verification-authority');
const { login, password, seedAccount, settledDeliveries, sha256, signIn, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');
const { json, startOAuth, until } = require('./helpers/identity-clouds.cjs');

// Barreras: sin una pausa que coincida, cada paso continúa al momento. `found:` responde «sin grupo» (MASTER falso).
async function startBarriers() {
  const holds = new Set();
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    if (name.startsWith('found:')) return res.end('');
    const hold = [...holds].find(candidate => name.startsWith(candidate.prefix));
    if (!hold) return res.end('go');
    hold.waiting.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    hold(prefix) {
      const hold = { prefix, waiting: [] };
      holds.add(hold);
      return {
        async reach(request) {
          const early = request.then(response => assert.fail(`${prefix}: respondió antes (${response.status} ${response.text})`));
          early.catch(() => {});
          await Promise.race([early, until(() => hold.waiting.length >= 1, `${prefix}: no llegó`)]);
        },
        release() {
          holds.delete(hold);
          for (const res of hold.waiting.splice(0)) res.end('go');
        },
      };
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

let chatBase = 1_000_900_000;
// `seed` va antes de arrancar el Cloud: server.js carga las cuentas de PostgreSQL al arrancar y no ve las que se crean después.
function withCloud(exercise, { seed = async () => null } = {}) {
  return withAccountsPostgres(async ({ pool, start }) => {
    const seeded = await seed(pool);
    const barriers = await startBarriers();
    try {
      chatBase += 1000;
      const cloud = await start('e5', { worker: '../account-e5-characterization.integration.cjs',
        args: [`--barrier=${barriers.port}`, `--chat-base=${chatBase}`, '--e5-worker'] });
      cloud.call = (method, path, { token, body, headers, signal } = {}) => cloud.request(path.slice('/auth/'.length), {
        method, body, signal, headers: { ...headers, ...(token && { authorization: 'Bearer ' + token }) },
      });
      await exercise({ pool, barriers, cloud, seeded });
    } finally {
      await barriers.close();
    }
  }, { characterizeMultipleClouds: true });
}

async function resetToken(cloud, email) {
  await cloud.post('password/reset/request', { email }, undefined, 202);
  const mail = cloud.mail().filter(message => message.kind === 'password_reset' && message.to === email);
  assert.ok(mail.length > 0, `sin correo de reset para ${email}`);
  return mail.at(-1).token;
}

const completeReset = (cloud, token, newPassword) => cloud.request('password/reset/complete', { body: { token, newPassword } });

// Otra cuenta guarda el estado de cuentas (`mfa/setup` guarda siempre).
const otherSaves = (cloud, token) => cloud.post('mfa/setup', {}, token);

// H1, H2, H6 y H7 eran X130, X131, X135 y X136. El puente de `main` (1b7d1f9) ya los invierte antes de P10.
test('H1: un guardado de otra cuenta mientras el reset espera a PG no devuelve la clave antigua', { timeout: 150_000 }, async () => {
  await withCloud(async ({ barriers, cloud, seeded: { victim, otherToken } }) => {
    const token = await resetToken(cloud, victim.email);
    const paused = barriers.hold(`revoke-read:${victim.id}`);
    const resetting = completeReset(cloud, token, 'e5-h1-reset-password');
    await paused.reach(resetting);
    await otherSaves(cloud, otherToken);
    paused.release();
    assert.equal((await resetting).status, 200, 'el reset responde 200');
    // X130 (§2.2 reset/complete, §1.2): la clave nueva vale y la antigua no.
    await login(cloud, victim, { secret: password, status: 401 });
    await login(cloud, victim, { secret: 'e5-h1-reset-password', status: 200 });
  }, {
    async seed(pool) {
      const victim = await seedAccount(pool, 'e5-h1', 301);
      const other = await seedAccount(pool, 'e5-h1-other', 302);
      // H1 solo necesita una sesión viva para que la otra cuenta ejecute mfa/setup.
      // Sembrarla evita que la KDF, el vínculo y el COMMIT del primer login formen parte de la preparación HTTP.
      const otherToken = randomBytes(32).toString('base64url');
      await pool.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
        VALUES ($1, $2, now(), now() + interval '1 hour')`, [sha256(otherToken), other.id]);
      return { victim, otherToken };
    },
  });
});

test('H2: dos resets con un guardado después de cada uno no reviven la clave anterior a ambos', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud, seeded: [victim, other] }) => {
    const otherToken = await signIn(cloud, other);
    for (const next of ['e5-h2-reset-one', 'e5-h2-reset-two']) {
      assert.equal((await completeReset(cloud, await resetToken(cloud, victim.email), next)).status, 200);
      await otherSaves(cloud, otherToken);
    }
    // X131 (§1.4 «clave K1→K2→K1», §2.2 reset/complete): solo vale la última clave.
    for (const [secret, status] of [[password, 401], ['e5-h2-reset-one', 401], ['e5-h2-reset-two', 200]]) {
      await login(cloud, victim, { secret, status });
    }
  }, { seed: async pool => [await seedAccount(pool, 'e5-h2', 303), await seedAccount(pool, 'e5-h2-other', 304)] });
});

test('H4/X133: solo el navegador iniciador completa y recoge el OAuth', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud }) => {
    const flow = await startOAuth(cloud, 'e5-h4-victim', 'e5-h4-installation');
    assert.equal((await flow.callback({ foreignBrowser: true })).status, 400);
    assert.equal((await flow.callback()).status, 200, 'la petición ajena no consume la vuelta');
    assert.equal((await flow.poll({ foreignBrowser: true })).status, 400);
    assert.match(json(await flow.poll()).token, /^[A-Za-z0-9_-]{43}$/);
  });
});

test('H6: un cambio de clave detenido en su KDF no deshace un reset que terminó mientras tanto', { timeout: 150_000 }, async () => {
  await withCloud(async ({ barriers, cloud, seeded: victim }) => {
    const session = await signIn(cloud, victim);
    const token = await resetToken(cloud, victim.email);
    const paused = barriers.hold('hash:e5-h6-change-password');
    const changing = cloud.request('password/change', { body: { currentPassword: password, newPassword: 'e5-h6-change-password' },
      headers: { authorization: `Bearer ${session}` } });
    await paused.reach(changing);
    assert.equal((await completeReset(cloud, token, 'e5-h6-reset-password')).status, 200);
    paused.release();
    assert.equal((await changing).status, 401, 'X135 (§2.2 password/change, §1.2): `S`/`G` cambiaron; rechazo sin escribir');
    // X135 (§1.4): gana el reset; la clave del cambio no vale.
    await login(cloud, victim, { secret: 'e5-h6-change-password', status: 401 });
    await login(cloud, victim, { secret: 'e5-h6-reset-password', status: 200 });
  }, {
    // Con el email verificado, el cambio de clave no pide permiso (protectPasswordChange).
    async seed(pool) {
      const victim = await seedAccount(pool, 'e5-h6', 305);
      await markVerifiedEmail(pool, victim.id, victim.email, { verifiedAt: new Date().toISOString() });
      return victim;
    },
  });
});

test('H7: una cuenta solo de Google fija clave por reset y el login la acepta', { timeout: 150_000 }, async () => {
  await withCloud(async ({ cloud }) => {
    const flow = await startOAuth(cloud, 'e5-h7-google', 'e5-h7-installation');
    assert.equal((await flow.callback()).status, 200);
    const created = json(await flow.poll());
    const account = { id: created.user.id, email: flow.email, installation: 'e5-h7-installation' };
    assert.equal((await completeReset(cloud, await resetToken(cloud, account.email), 'e5-h7-reset-password')).status, 200);
    // X136 (§2.2 reset/complete, §1.2 «clave nueva»): la clave del reset vale para entrar.
    await login(cloud, account, { secret: 'e5-h7-reset-password', status: 200 });
  });
});

// ── §3.2: cerrojos asesores observados en PostgreSQL (solo lectura). Un cerrojo `bigint` de `hashtextextended(clave, 0)` aparece en
// pg_locks con objsubid 1, classid = 32 bits altos y objid = 32 bits bajos.
async function advisory(pool, key) {
  const { rows } = await pool.query(`SELECT l.pid, l.granted, a.application_name, a.wait_event_type
    FROM pg_locks AS l JOIN pg_stat_activity AS a ON a.pid = l.pid
    WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND l.classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295) AND l.objid::bigint = (hashtextextended($1, 0) & 4294967295)
    ORDER BY l.granted DESC, l.pid`, [key]);
  return rows;
}

async function register(cloud, name, installationId) {
  const email = `${name}@signup.example.test`;
  const response = await cloud.call('POST', '/auth/register', {
    body: { email, username_base: name.replaceAll('-', '').slice(0, 20), password: `${name}-password`, beatgalerUserId: installationId },
  });
  return { email, response };
}

test('§3.2: el registro toma el cerrojo `pending-signup:<email>` durante la KDF y otro registro del mismo email espera', { timeout: 150_000 }, async () => {
  await withCloud(async ({ pool, barriers, cloud }) => {
    const name = 'e5-lock-register';
    const key = `pending-signup:${name}@signup.example.test`;
    const paused = barriers.hold(`hash:${name}-password`);
    const first = register(cloud, name, 'e5-lock-install-1').then(({ response }) => response);
    await paused.reach(first);
    const [holder] = await advisory(pool, key);
    assert.deepEqual([holder?.granted, holder?.application_name], [true, 'beatgaler-cloud'], 'la KDF corre con el cerrojo de sesión');
    const second = register(cloud, name, 'e5-lock-install-2').then(({ response }) => response);
    // N3 (main 88122fb, pending-signup-service.js `begin`): las altas nuevas empiezan de una en una y las demás esperan en
    // el proceso, sin cliente de PostgreSQL. El segundo registro ya no espera en pg_locks: solo está el del primero.
    for (let i = 0; i < 20; i++) {
      assert.deepEqual((await advisory(pool, key)).map(row => row.pid), [holder.pid], 'el segundo registro espera sin cliente de PG');
      await delay(25);
    }
    paused.release();
    assert.equal((await first).status, 202);
    await second;
    assert.deepEqual(await advisory(pool, key), [], 'el cerrojo se libera al terminar');
    // P10 INVIERTE (§3.2): la clave pasa a `bg:email:<email>` en identity-keys, como `(1, hashtext)` y dentro de una TX corta, sin KDF.
  });
});

test('§3.2: la activación conserva `signup-activation:<id>` mientras `begin` toma la capacidad en otra conexión', { timeout: 150_000 }, async () => {
  await withCloud(async ({ pool, barriers, cloud }) => {
    const name = 'e5-lock-activate';
    const { email, response } = await register(cloud, name, 'e5-lock-install-3');
    const registered = json(response, 202);
    await settledDeliveries(pool, registered.signup_id);
    const [message] = cloud.mail().filter(mail => mail.kind === 'email_verification' && mail.to === email);
    assert.ok(message, 'sin correo del alta');
    const paused = barriers.hold('commit:begin');
    const verifying = cloud.call('POST', '/auth/signup/verify', {
      body: { signup_id: registered.signup_id, continuation_secret: registered.continuation_secret, code: message.token },
    });
    await paused.reach(verifying);
    const [activation] = await advisory(pool, `signup-activation:${registered.signup_id}`);
    // E5 §3.2: la capacidad es la clave de dos enteros (2, 0).
    const [capacity] = (await pool.query(`SELECT l.pid, l.granted FROM pg_locks AS l WHERE l.locktype = 'advisory'
      AND l.objsubid = 2 AND l.classid = 2 AND l.objid = 0
      AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rows;
    assert.equal(activation?.granted, true, 'la activación mantiene su cerrojo de sesión');
    assert.equal(capacity?.granted, true, 'begin tiene la capacidad antes de su COMMIT');
    assert.notEqual(activation.pid, capacity.pid, 'dos conexiones: el cerrojo de la activación y la TX de begin');
    paused.release();
    await verifying;
    // P10 INVIERTE (§3.2, §4): sin cerrojo de alta (concesión con plazo) y la capacidad pasa a `(2, 0)` (P9-B).
  });
});
