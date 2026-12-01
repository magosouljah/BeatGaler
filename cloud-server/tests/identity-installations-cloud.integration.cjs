'use strict';

// E3b con PostgreSQL efímero y procesos reales de server.js. Las barreras fijan el orden (helpers/identity-installations.worker.cjs).
// Cada caso crea sus propias cuentas e instalaciones: la base es la misma para todo el archivo.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { emailHash } = require('../email-verification-authority');
const { stableUserId } = require('../signup-activation-coordinator');
const { password, seedAccount, sessionHashes, sha256, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

const otherAccount = 'This installation belongs to another BeatGaler account.';
const busy = 'This installation is already being claimed by another authenticated flow. Try again.';
const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
let chatBase = 1_000_700_000;
// El workflow D6 ejecuta varios archivos sobre la misma base: solo cuenta lo que crea este.
let earlierReservations;
const reservations = async pool => (await pool.query('SELECT installation_id FROM account_installations WHERE user_id IS NULL'))
  .rows.map(entry => entry.installation_id);

async function until(check, message, tries = 1000) {
  for (let i = 0; i < tries; i++) {
    const value = await check();
    if (value) return value;
    await delay(10);
  }
  return assert.fail(message);
}

// Responde a las barreras de los procesos. Sin una pausa que coincida, continúan al momento.
async function startBarriers() {
  const holds = new Set();
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const hold = [...holds].find(candidate => candidate.matches(name));
    if (!hold) return res.end('go');
    hold.waiting.push(res);
    hold.arrive(name);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    // Detiene los pasos cuyo nombre empieza por `prefix`.
    hold(prefix) {
      const arrival = Promise.withResolvers();
      const hold = { matches: name => name.startsWith(prefix), waiting: [], arrive: arrival.resolve };
      holds.add(hold);
      return {
        // El nombre del primer paso que llega.
        arrived: arrival.promise,
        // Responde solo al primero y mantiene detenidos los demás.
        answerFirst: answer => hold.waiting.shift().end(answer),
        // Espera a que lleguen `count`. Si alguna de las peticiones termina antes, la prueba falla.
        async reach(requests, count = 1) {
          const early = Promise.race([requests].flat().map(request => request
            .then(response => assert.fail(`${prefix}: respondió antes (${response.status} ${response.text})`))));
          early.catch(() => {});
          await Promise.race([early, until(() => hold.waiting.length >= count, `${prefix}: llegaron ${hold.waiting.length} de ${count}`)]);
        },
        release(answer = 'go') {
          holds.delete(hold);
          for (const res of hold.waiting.splice(0)) res.end(answer);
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

function withClouds(exercise) {
  return withAccountsPostgres(async ({ pool, start }) => {
    earlierReservations ??= new Set(await reservations(pool));
    const barriers = await startBarriers();
    const clouds = [];
    try {
      await exercise({
        pool, barriers,
        async cloud(name, { poolMax } = {}) {
          const worker = 'identity-installations.worker.cjs';
          chatBase += 1000;
          const child = await start(name, { worker, poolMax, args: [`--barrier=${barriers.port}`, `--chat-base=${chatBase}`] });
          clouds.push(child);
          return Object.assign(child, {
            // Los correos de alta salen de una tabla común: puede enviarlos cualquier proceso del caso, no solo este.
            deliveries: () => clouds.flatMap(each => each.mail()),
            stats: () => child.send({ stats: true }),
            async call(method, path, { token, body, signal = AbortSignal.timeout(30_000) } = {}) {
              const response = await fetch(`http://127.0.0.1:${child.port}${path}`, {
                method, signal,
                headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
                ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
              });
              return { status: response.status, cookies: response.headers.getSetCookie(), text: await response.text() };
            },
          });
        },
      });
    } finally {
      await barriers.close();
    }
  }, { characterizeMultipleClouds: true });
}

function json(response, status = 200) {
  assert.equal(response.status, status, response.text);
  return JSON.parse(response.text);
}

const login = (cloud, account, installationId) => cloud.call('POST', '/auth/login', {
  body: { email: account.email, password, beatgalerUserId: installationId },
});
const signIn = async (cloud, account, installationId) => json(await login(cloud, account, installationId)).token;
const row = async (pool, installationId) => (await pool.query(`SELECT user_id, reserved_by, reserved_until > clock_timestamp() AS live
  FROM account_installations WHERE installation_id = $1`, [installationId])).rows[0] ?? null;
const owner = async (pool, installationId) => (await row(pool, installationId))?.user_id ?? null;
const usersWithEmail = async (pool, email) => (await pool.query('SELECT id FROM users WHERE lower(email)=lower($1)', [email])).rows;
// Todo lo que un flujo podría haber creado para esa identidad.
const traces = async (pool, subject) => (await pool.query(`SELECT
  (SELECT count(*)::int FROM provider_identities WHERE provider_subject = $1) AS providers,
  (SELECT count(*)::int FROM users WHERE lower(email) = lower($1) || '@oauth.example.test') AS emails,
  (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM vaults) AS vaults`, [subject])).rows[0];
const expireReservation = (pool, installationId) => pool.query(`UPDATE account_installations
  SET reserved_until = now() - interval '1 second' WHERE installation_id = $1 AND user_id IS NULL`, [installationId]);
const vaults = async (pool, userId) => (await pool.query('SELECT 1 FROM vaults WHERE user_id = $1', [userId])).rowCount;

async function seedWithoutVault(pool, name, number) {
  const account = await seedAccount(pool, name, number);
  await pool.query('DELETE FROM vaults WHERE user_id = $1', [account.id]);
  return account;
}

// `subject` identifica al usuario de Google. Su correo es `<subject>@oauth.example.test`.
async function startOAuth(cloud, subject, installationId, { provider = 'google', token, reauthToken } = {}) {
  const started = json(await cloud.call('POST', '/auth/oauth/start',
    { token, body: { provider, beatgalerUserId: installationId, reauthToken } }));
  const query = new URLSearchParams({ state: new URL(started.authorization_url).searchParams.get('state'), code: subject });
  return {
    token: `oauth:${started.flow_id}`,
    email: `${subject}@oauth.example.test`,
    callback: options => cloud.call('GET', `/auth/oauth/${provider}/callback?${query}`, options),
    poll: () => cloud.call('POST', '/auth/oauth/poll', { body: { flowId: started.flow_id } }),
  };
}

async function startSignup(cloud, name, installationId) {
  const email = `${name}@signup.example.test`;
  const registered = json(await cloud.call('POST', '/auth/register', {
    body: { email, username_base: name.replaceAll('-', '').slice(0, 20), password, beatgalerUserId: installationId },
  }), 202);
  const received = () => cloud.deliveries().filter(mail => mail.kind === 'email_verification' && mail.to === email);
  const messages = await until(() => received().length > 0 && received(), `no llegó el correo de ${email}`);
  assert.equal(messages.length, 1, `correos de ${email}`);
  const [message] = messages;
  const signup = { signup_id: registered.signup_id, continuation_secret: registered.continuation_secret };
  return {
    email, credentials: signup, userId: stableUserId(registered.signup_id), token: `signup:${registered.signup_id}`,
    verify: () => cloud.call('POST', '/auth/signup/verify', { body: { ...signup, code: message.token } }),
    status: () => cloud.call('POST', '/auth/signup/status', { body: signup }),
    state: async pool => (await pool.query('SELECT status FROM pending_signups WHERE id = $1', [registered.signup_id])).rows[0].status,
  };
}

// Abandona una petición detenida en `hold` y espera a que el servidor vea el cierre.
async function abandon(cloud, hold, request) {
  const { abandoned } = await cloud.stats();
  const controller = new AbortController();
  const pending = request({ signal: controller.signal });
  await hold.reach(pending);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await until(async () => (await cloud.stats()).abandoned > abandoned, 'el servidor no vio cerrarse la conexión');
}

// Un cliente retenido no vuelve nunca durante la pausa. Uno de un trabajo periódico, sí.
const noneBorrowed = cloud => until(async () => (await cloud.stats()).borrowed === 0, 'quedan clientes retenidos durante la pausa');

test('defecto 1: quien leyó «sin dueño» y perdió la carrera no sobrescribe; recibe 403 sin sesión', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const first = await seedAccount(pool, 'race-first', 201);
    const second = await seedAccount(pool, 'race-second', 202);
    const a = await cloud('race-a');
    const b = await cloud('race-b');
    const paused = barriers.hold(`kdf:${first.id}`);
    const loser = login(a, first, 'race-installation');
    await paused.reach(loser);
    await noneBorrowed(a);
    const winner = await signIn(b, second, 'race-installation');
    paused.release();
    assert.equal(json(await loser, 403).error, otherAccount);
    assert.deepEqual(await sessionHashes(pool, first), []);
    assert.deepEqual(await sessionHashes(pool, second), [sha256(winner)]);
    assert.equal(await owner(pool, 'race-installation'), second.id);
    assert.equal(json(await login(a, first, 'race-installation'), 403).error, otherAccount);
    json(await a.call('POST', '/events/ticket', { token: winner }));
  });
});

test('dos logins a la vez: el mismo usuario entra dos veces; dos usuarios se serializan en el COMMIT', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const same = await seedAccount(pool, 'commit-same', 203);
    const rival = await seedAccount(pool, 'commit-rival', 204);
    const a = await cloud('commit-a');
    const b = await cloud('commit-b');
    for (const [second, installationId, status] of [[same, 'commit-same', 200], [rival, 'commit-rival', 403]]) {
      const paused = barriers.hold('commit:issue');
      const holding = login(a, same, installationId);
      await paused.reach(holding);
      const waiting = login(b, second, installationId);
      // El segundo espera el bloqueo del primero: el de su usuario o el de la instalación.
      await until(async () => (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND application_name = 'beatgaler-cloud' AND wait_event_type = 'Lock'`)).rowCount === 1, 'el segundo login no esperó');
      paused.release();
      json(await holding);
      const result = json(await waiting, status);
      if (status === 403) assert.equal(result.error, otherAccount);
      assert.equal(await owner(pool, installationId), same.id);
    }
    assert.equal((await sessionHashes(pool, same)).length, 3);
    assert.deepEqual(await sessionHashes(pool, rival), []);
  });
});

test('logout y un login simultáneo del mismo usuario: la sesión nueva conserva su vínculo; repetir el logout no lo quita', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'logout-race', 205);
    const next = await seedAccount(pool, 'logout-next', 206);
    const a = await cloud('logout-a');
    const b = await cloud('logout-b');
    const old = await signIn(a, account, 'logout-installation');
    const paused = barriers.hold('commit:logout');
    const logout = a.call('POST', '/auth/logout', { token: old });
    await paused.reach(logout);
    assert.equal(await owner(pool, 'logout-installation'), account.id, 'nada cambia antes del COMMIT');
    const entering = login(b, account, 'logout-installation');
    await until(async () => (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
      AND application_name = 'beatgaler-cloud' AND wait_event_type = 'Lock'`)).rowCount === 1, 'el login no esperó');
    paused.release();
    json(await logout);
    const { token } = json(await entering);
    assert.deepEqual(await sessionHashes(pool, account), [sha256(token)]);
    assert.equal(await owner(pool, 'logout-installation'), account.id);
    json(await a.call('POST', '/events/ticket', { token }));

    // Con el acuse perdido y el COMMIT aplicado, el testigo confirma el logout. Sin aplicar, la sesión y el vínculo siguen.
    let lost = barriers.hold('commit:logout');
    let leaving = a.call('POST', '/auth/logout', { token });
    await lost.reach(leaving);
    lost.release('lost-unapplied');
    const failed = await leaving;
    assert.equal(json(failed, 503).code, unavailable);
    assert.deepEqual(failed.cookies, []);
    assert.equal(await owner(pool, 'logout-installation'), account.id);
    json(await b.call('POST', '/events/ticket', { token }));
    lost = barriers.hold('commit:logout');
    leaving = a.call('POST', '/auth/logout', { token });
    await lost.reach(leaving);
    lost.release('lost-applied');
    json(await leaving);
    assert.deepEqual(await sessionHashes(pool, account), []);
    assert.equal(await owner(pool, 'logout-installation'), null);
    await signIn(b, next, 'logout-installation');
    assert.equal(await owner(pool, 'logout-installation'), next.id);
  });
});

test('login con el acuse del COMMIT perdido: aplicado entra; sin aplicar, 503 sin token, sesión ni vínculo', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'lost-ack', 207);
    const a = await cloud('lost-ack');
    for (const answer of ['lost-unapplied', 'lost-applied']) {
      const installationId = `lost-ack-${answer}`;
      const paused = barriers.hold('commit:issue');
      const request = login(a, account, installationId);
      await paused.reach(request);
      paused.release(answer);
      const response = await request;
      if (answer === 'lost-applied') {
        const { token } = json(response);
        assert.deepEqual(await sessionHashes(pool, account), [sha256(token)]);
        assert.equal(await owner(pool, installationId), account.id);
        json(await a.call('POST', '/events/ticket', { token }));
      } else {
        assert.equal(json(response, 503).code, unavailable);
        assert.doesNotMatch(response.text, /"token"/);
        assert.deepEqual(response.cookies, []);
        assert.deepEqual(await sessionHashes(pool, account), []);
        assert.equal(await row(pool, installationId), null);
      }
    }
    await noneBorrowed(a);
  });
});

test('defecto 2: tras disconnect y el vínculo de B, un poll pendiente de A no le quita la instalación', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const b = await seedAccount(pool, 'poll-b', 208);
    const one = await cloud('poll-one');
    const two = await cloud('poll-two');
    const setup = await startOAuth(one, 'poll-user', 'poll-installation');
    assert.equal((await setup.callback()).status, 200);
    const { token: active, user } = json(await setup.poll());
    const pending = await startOAuth(one, 'poll-user', 'poll-second');
    assert.equal((await pending.callback()).status, 200);
    assert.equal(await owner(pool, 'poll-second'), user.id);

    // `two` arrancó antes de que existiera esta cuenta, así que sus peticiones van a `one`.
    json(await one.call('POST', '/auth/session', { token: active, body: { beatgalerUserId: 'poll-second' } }));
    json(await one.call('POST', '/telegram/disconnect', { token: active }));
    assert.equal(await row(pool, 'poll-second'), null);
    const linked = await signIn(two, b, 'poll-second');
    const refused = await pending.poll();
    assert.equal(json(refused, 403).error, otherAccount);
    assert.doesNotMatch(refused.text, /"token"/);
    assert.equal(await owner(pool, 'poll-second'), b.id);
    json(await one.call('POST', '/events/ticket', { token: linked }));
    // La sesión que desconectó conserva su instalación, pero ya no está autorizada en ella.
    assert.equal(json(await one.call('POST', '/events/ticket', { token: active }), 403).error,
      'This installation is not authorized for the signed-in account.');
    assert.equal(json(await one.call('POST', '/telegram/disconnect', { token: active }), 403).error,
      'This installation is not authorized for the signed-in account.');
    assert.equal(await owner(pool, 'poll-second'), b.id);
  });
});

test('OAuth nuevo reserva entre procesos: ni un login ni otro OAuth ni un alta crean nada con la misma instalación', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'reserve-login', 209);
    const a = await cloud('reserve-a');
    const b = await cloud('reserve-b');
    const winner = await startOAuth(a, 'reserve-winner', 'reserve-installation');
    const rival = await startOAuth(b, 'reserve-rival', 'reserve-installation');
    const signup = await startSignup(b, 'reserve-signup', 'reserve-installation');
    const paused = barriers.hold('provider:reserve-winner');
    const callback = winner.callback();
    await paused.reach(callback);
    await noneBorrowed(a);
    assert.deepEqual(await row(pool, 'reserve-installation'), { user_id: null, reserved_by: winner.token, live: true });

    assert.equal(json(await login(b, account, 'reserve-installation'), 403).error, busy);
    assert.deepEqual(await sessionHashes(pool, account), []);
    assert.equal(json(await rival.callback(), 403).error, busy);
    assert.equal(json(await rival.poll(), 403).error, 'This BeatGaler installation changed ownership during sign-in. Start again.');
    assert.equal(json(await signup.verify(), 409).code, 'INSTALLATION_CLAIM_BUSY');
    assert.equal(await signup.state(pool), 'RETRYABLE');
    for (const email of [rival.email, signup.email]) assert.deepEqual(await usersWithEmail(pool, email), []);
    assert.equal((await row(pool, 'reserve-installation')).reserved_by, winner.token, 'nadie libera la reserva ajena');

    paused.release();
    assert.equal((await callback).status, 200);
    const delivered = json(await winner.poll());
    assert.equal(await owner(pool, 'reserve-installation'), delivered.user.id);
    assert.equal(json(await login(b, account, 'reserve-installation'), 403).error, otherAccount);
    // El alta puede reintentar. Ahora hay otro dueño: termina sin crear la cuenta.
    assert.equal(json(await signup.status(), 409).code, 'INSTALLATION_CONFLICT');
    assert.equal(await signup.state(pool), 'CANCELLED');
    assert.deepEqual(await usersWithEmail(pool, signup.email), []);
  });
});

test('un alta en Telegram conserva su reserva frente a OAuth y login de otro proceso; al terminar es la dueña', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'activation-login', 210);
    const a = await cloud('activation-a');
    const b = await cloud('activation-b');
    const signup = await startSignup(a, 'activation-signup', 'activation-installation');
    const oauth = await startOAuth(b, 'activation-oauth', 'activation-installation');
    const paused = barriers.hold(`telegram:${signup.userId}`);
    const verifying = signup.verify();
    await paused.reach(verifying);
    assert.deepEqual(await row(pool, 'activation-installation'), { user_id: null, reserved_by: signup.token, live: true });
    assert.equal(json(await oauth.callback(), 403).error, busy);
    assert.deepEqual(await usersWithEmail(pool, oauth.email), []);
    assert.equal(json(await login(b, account, 'activation-installation'), 403).error, busy);
    paused.release();
    const activated = json(await verifying);
    assert.equal(activated.status, 'ACTIVE');
    assert.deepEqual(await row(pool, 'activation-installation'), { user_id: signup.userId, reserved_by: null, live: null });
    assert.deepEqual(await sessionHashes(pool, { id: signup.userId }), [sha256(activated.token)]);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('defecto 3: cerrar HTTP durante Telegram no libera la reserva ni permite vincular sin ella', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'closed-login', 211);
    const a = await cloud('closed-a');
    const b = await cloud('closed-b');

    // Con la reserva vigente, el flujo termina y el poll entrega su resultado.
    const kept = await startOAuth(a, 'closed-kept', 'closed-kept');
    let paused = barriers.hold('telegram:');
    await abandon(a, paused, kept.callback);
    await noneBorrowed(a);
    assert.deepEqual(await row(pool, 'closed-kept'), { user_id: null, reserved_by: kept.token, live: true });
    assert.equal(json(await login(b, account, 'closed-kept'), 403).error, busy);
    paused.release();
    const delivered = await until(async () => {
      const response = json(await kept.poll());
      return response.pending ? null : response;
    }, 'el flujo no terminó');
    assert.equal(await owner(pool, 'closed-kept'), delivered.user.id);

    // Telegram tarda más que el plazo y otra cuenta ocupa la instalación: el flujo falla y nunca la sobrescribe.
    const late = await startOAuth(a, 'closed-late', 'closed-late');
    paused = barriers.hold('telegram:');
    await abandon(a, paused, late.callback);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'closed-late'");
    const winner = await signIn(b, account, 'closed-late');
    paused.release();
    const refused = await until(async () => {
      const response = await late.poll();
      return response.status === 200 ? null : response;
    }, 'el flujo no terminó');
    assert.equal(json(refused, 403).error, otherAccount);
    assert.equal(await owner(pool, 'closed-late'), account.id);
    const [created] = await usersWithEmail(pool, late.email);
    assert.deepEqual(await sessionHashes(pool, created), [], 'la cuenta pudo quedar creada, pero sin sesión ni vínculo');
    json(await b.call('POST', '/events/ticket', { token: winner }));

    // Si nadie la ocupa, la reserva vencida aún es suya y puede convertirla en vínculo.
    const expired = await startOAuth(a, 'closed-expired', 'closed-expired');
    paused = barriers.hold('telegram:');
    const callback = expired.callback();
    await paused.reach(callback);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'closed-expired'");
    paused.release();
    assert.equal((await callback).status, 200);
    assert.equal(await owner(pool, 'closed-expired'), json(await expired.poll()).user.id);

    // Un login abandonado no vincula ni crea una sesión.
    const before = await sessionHashes(pool, account);
    paused = barriers.hold(`kdf:${account.id}`);
    await abandon(b, paused, ({ signal }) => b.call('POST', '/auth/login', {
      signal, body: { email: account.email, password, beatgalerUserId: 'closed-login' },
    }));
    paused.release();
    // Otro login posterior de la misma cuenta, completo, da tiempo a que el abandonado termine antes de comprobarlo.
    const token = await signIn(b, account, 'closed-control');
    assert.deepEqual(await sessionHashes(pool, account), [...before, sha256(token)].sort());
    assert.equal(await row(pool, 'closed-login'), null);
  });
});

test('si la reserva vence durante el proveedor, OAuth no crea ni cambia cuenta, proveedor o grupo', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'renewal-login', 212);
    const linking = await seedAccount(pool, 'renewal-linking', 214);
    await pool.query('INSERT INTO user_email_verifications(user_id,email_hash,verified_at) VALUES($1,$2,now())', [linking.id, emailHash(linking.email)]);
    const a = await cloud('renewal-a');
    const b = await cloud('renewal-b');
    const telegram = barriers.hold('telegram:');
    // Cada espera del proveedor, para una cuenta nueva y para una existente. `prepareX` confirma en cuanto llega el perfil.
    for (const [provider, step] of [['google', 'provider'], ['x', 'provider'], ['x', 'x-profile']]) {
      for (const existing of [false, true]) {
        const id = `renewal-${provider}-${step}-${existing ? 'link' : 'new'}`;
        let options = { provider };
        if (existing) {
          const token = await signIn(a, linking, id);
          const { reauth_token: reauthToken } = json(await a.call('POST', '/auth/reauth', { token, body: { password } }));
          json(await a.call('POST', '/telegram/disconnect', { token }));
          options = { provider, token, reauthToken };
        }
        const flow = await startOAuth(a, id, id, options);
        const before = await traces(pool, id);
        const paused = barriers.hold(`${step}:${id}`);
        const callback = flow.callback();
        await paused.reach(callback);
        await expireReservation(pool, id);
        const token = await signIn(b, rival, id);
        paused.release();
        const outcome = await Promise.race([callback.then(({ status }) => status), telegram.arrived]);
        assert.equal(outcome, 403, `${id}: sin reserva no se llega a Telegram`);
        assert.deepEqual(await traces(pool, id), before, `${id}: no crea ni cambia nada`);
        assert.equal(await owner(pool, id), rival.id);
        json(await b.call('POST', '/events/ticket', { token }));
        if (!existing) assert.equal(json(await flow.poll(), 403).error, busy);
      }
    }
    const { rows: [{ username }] } = await pool.query('SELECT username FROM users WHERE id = $1', [linking.id]);
    assert.equal(username, 'renewallinking#0001', 'la cuenta existente no cambió');
    telegram.release();
  });
});

test('si la reserva se pierde tras preparar X, el núcleo no guarda nada ni contacta con Telegram', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'prepared-login', 216);
    const a = await cloud('prepared-a');
    const b = await cloud('prepared-b');
    const flow = await startOAuth(a, 'prepared-user', 'prepared-installation', { provider: 'x' });
    const paused = barriers.hold('x-prepared:prepared-user');
    const callback = flow.callback();
    await paused.reach(callback);
    // `prepareX` ya confirmó la identidad (E5). Lo siguiente que confirmaría un proveedor es el núcleo.
    const prepared = await traces(pool, 'prepared-user');
    const saving = barriers.hold('commit:provider');
    const telegram = barriers.hold('telegram:');
    await expireReservation(pool, 'prepared-installation');
    await signIn(b, rival, 'prepared-installation');
    paused.release();
    const outcome = await Promise.race([callback.then(({ status }) => status), saving.arrived, telegram.arrived]);
    assert.equal(outcome, 403, 'el núcleo siguió sin su reserva');
    assert.deepEqual(await traces(pool, 'prepared-user'), prepared);
    assert.equal(await owner(pool, 'prepared-installation'), rival.id);
    saving.release();
    telegram.release();
    assert.equal(json(await flow.poll(), 403).error, busy);
  });
});

test('si la reserva se pierde mientras se guarda la cuenta, OAuth no contacta con Telegram', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const rival = await seedAccount(pool, 'saving-login', 215);
    const a = await cloud('saving-a');
    const b = await cloud('saving-b');
    const flow = await startOAuth(a, 'saving-user', 'saving-installation');
    const saving = barriers.hold('commit:provider');
    const telegram = barriers.hold('telegram:');
    const callback = flow.callback();
    await saving.reach(callback);
    await expireReservation(pool, 'saving-installation');
    await signIn(b, rival, 'saving-installation');
    saving.release();
    // Si contactara con Telegram, quedaría detenido allí: la carrera termina con el nombre de ese paso.
    const outcome = await Promise.race([callback.then(({ status }) => status), telegram.arrived]);
    assert.equal(outcome, 403, 'contactó con Telegram sin su reserva');
    telegram.release();
    assert.equal(json(await flow.poll(), 403).error, busy);
    // La cuenta ya se estaba guardando: es la ventana que cierra E5.
    const [created] = await usersWithEmail(pool, flow.email);
    assert.equal(await vaults(pool, created.id), 0);
    assert.equal(await owner(pool, 'saving-installation'), rival.id);
  });
});

// Los procesos que tienen (`granted`) o esperan el cerrojo de esa alta.
const ACTIVATION_LOCK = `FROM pg_locks AS l, (SELECT hashtextextended($1, 0) AS key) AS k
  WHERE l.locktype = 'advisory' AND l.granted = $2 AND l.objsubid = 1
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`;

test('si PG corta la espera del cerrojo de una ejecución viva, la segunda no cambia su estado ni libera su reserva', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const a = await cloud('wait-a');
    const b = await cloud('wait-b');
    const signup = await startSignup(a, 'wait-signup', 'wait-installation');
    const paused = barriers.hold(`telegram:${signup.userId}`);
    const first = signup.verify();
    await paused.reach(first);
    // Aunque el alta parezca abandonada, B debe esperar: A tiene el cerrojo y sigue en Telegram.
    await pool.query("UPDATE pending_signups SET updated_at = now() - interval '1 hour' WHERE id = $1", [signup.credentials.signup_id]);
    const state = async () => [await signup.state(pool), await row(pool, 'wait-installation'), (await pool.query(
      'SELECT step, state, attempt_count FROM auth_provisioning_ledger WHERE signup_id = $1 ORDER BY step',
      [signup.credentials.signup_id])).rows];
    const before = await state();
    assert.deepEqual(before.slice(0, 2), ['PROVISIONING', { user_id: null, reserved_by: signup.token, live: true }]);

    const second = b.call('POST', '/auth/signup/status', { body: signup.credentials });
    const lock = [`signup-activation:${signup.credentials.signup_id}`, false];
    const waiting = await until(async () => (await pool.query(`SELECT l.pid ${ACTIVATION_LOCK}`, lock)).rows[0], 'B no esperó el cerrojo');
    // El mismo error que `statement_timeout` (57014): falla la consulta y la conexión sigue viva.
    assert.deepEqual((await pool.query('SELECT pg_cancel_backend($1) AS cancelled', [waiting.pid])).rows, [{ cancelled: true }]);
    const response = await second;
    assert.ok(response.status >= 500, response.text);
    assert.deepEqual(await state(), before, 'B no escribió ni liberó nada de A');
    await noneBorrowed(b);
    // Se comprueba pronto: el pool también cierra, mucho después, los clientes que nadie usa.
    await until(async () => (await pool.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [waiting.pid])).rowCount === 0,
      'B devolvió al pool el cliente de un cerrojo sin confirmar', 200);

    paused.release();
    assert.equal(json(await first).status, 'ACTIVE');
    assert.deepEqual(await row(pool, 'wait-installation'), { user_id: signup.userId, reserved_by: null, live: null });
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('un alta que perdió la conexión de su cerrojo no suelta la reserva ni cambia el estado de su reintento', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const a = await cloud('lock-a');
    const b = await cloud('lock-b');
    const signup = await startSignup(a, 'lock-signup', 'lock-installation');
    const paused = barriers.hold(`telegram:${signup.userId}`);
    const first = signup.verify();
    await paused.reach(first);
    // PostgreSQL libera el cerrojo cuando termina la conexión que lo tiene. A sigue vivo, en Telegram.
    const { rows } = await pool.query(`SELECT pg_terminate_backend(l.pid) AS ended ${ACTIVATION_LOCK}`,
      [`signup-activation:${signup.credentials.signup_id}`, true]);
    assert.deepEqual(rows, [{ ended: true }]);
    await pool.query("UPDATE pending_signups SET updated_at = now() - interval '1 hour' WHERE id = $1", [signup.credentials.signup_id]);

    // B obtiene el cerrojo, renueva la misma reserva y espera también a Telegram.
    const second = b.call('POST', '/auth/signup/status', { body: signup.credentials });
    await paused.reach(second, 2);
    const state = async () => [await signup.state(pool), await row(pool, 'lock-installation')];
    const working = ['PROVISIONING', { user_id: null, reserved_by: signup.token, live: true }];
    assert.deepEqual(await state(), working);
    paused.answerFirst('fail');
    assert.equal((await first).status, 503);
    assert.deepEqual(await state(), working, 'A no cambió el estado ni soltó la reserva de B');
    await noneBorrowed(a);

    paused.release();
    assert.equal(json(await second).status, 'ACTIVE');
    assert.equal(await owner(pool, 'lock-installation'), signup.userId);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('si PG falla al reservar, el flujo termina con 400 en el poll; al recuperarse, uno nuevo funciona', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const a = await cloud('recover');
    const failed = await startOAuth(a, 'recover-user', 'recover-installation');
    await pool.query('ALTER TABLE account_installations RENAME TO account_installations_unavailable');
    try {
      assert.equal((await failed.callback()).status, 503);
    } finally {
      await pool.query('ALTER TABLE account_installations_unavailable RENAME TO account_installations');
    }
    assert.equal((await failed.callback()).status, 400);
    const ended = await failed.poll();
    assert.equal(json(ended, 400).error, 'OAuth sign-in request expired. Start again.');
    assert.deepEqual(ended.cookies, []);
    assert.deepEqual(await usersWithEmail(pool, failed.email), []);
    const next = await startOAuth(a, 'recover-user', 'recover-installation');
    assert.equal((await next.callback()).status, 200);
    assert.equal(await owner(pool, 'recover-installation'), json(await next.poll()).user.id);
  });
});

test('SSE: tras disconnect y el vínculo de otra cuenta, ni el ticket ni el stream de la sesión anterior siguen valiendo', { timeout: 120_000 }, async () => {
  await withClouds(async ({ pool, cloud }) => {
    const account = await seedAccount(pool, 'sse-account', 218);
    const next = await seedAccount(pool, 'sse-next', 219);
    const a = await cloud('sse');
    const token = await signIn(a, account, 'sse-installation');
    const ticket = async () => json(await a.call('POST', '/events/ticket', { token })).ticket;
    const open = value => fetch(`http://127.0.0.1:${a.port}/events?${new URLSearchParams({
      ticket: value, beatgalerUserId: 'sse-installation',
    })}`, { signal: AbortSignal.timeout(10_000) });
    const pending = await ticket();
    // fetch termina cuando llegan las cabeceras, así que el stream ya está abierto.
    const stream = await open(await ticket());
    assert.equal(stream.status, 200);
    json(await a.call('POST', '/telegram/disconnect', { token }));
    const received = await stream.text().catch(error => assert.fail(`el stream siguió abierto tras el disconnect: ${error.message}`));
    assert.match(received, /event: ready/);
    await signIn(a, next, 'sse-installation');
    const refused = await open(pending);
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: 'This installation is not authorized for the signed-in account.' });
    assert.deepEqual(await sessionHashes(pool, account), [sha256(token)], 'la sesión sigue viva');
  });
});

test('tras una caída en Telegram, OAuth espera al vencimiento y la misma alta reanuda con su reserva', { timeout: 180_000 }, async () => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const account = await seedAccount(pool, 'crash-login', 213);
    const a = await cloud('crash-a');
    const signup = await startSignup(a, 'crash-signup', 'crash-signup');
    const oauth = await startOAuth(a, 'crash-oauth', 'crash-oauth');
    const paused = barriers.hold('telegram:');
    // La conexión se corta al matar el proceso.
    const pending = [signup.verify(), oauth.callback()].map(request => request.then(response => ({ response }), error => ({ error })));
    await until(async () => (await row(pool, 'crash-signup'))?.live && (await row(pool, 'crash-oauth'))?.live, 'faltan las reservas');
    await until(async () => (await usersWithEmail(pool, signup.email)).length === 1, 'no se creó la cuenta');
    await paused.reach([], 2);
    await a.stop();
    for (const { error } of await Promise.all(pending)) assert.ok(error, 'ninguna petición respondió');
    paused.release();

    const b = await cloud('crash-b');
    assert.equal(json(await login(b, account, 'crash-oauth'), 403).error, busy);
    await pool.query("UPDATE account_installations SET reserved_until = now() - interval '1 second' WHERE installation_id = 'crash-oauth'");
    await signIn(b, account, 'crash-oauth');

    // La reserva del alta sigue vigente y no impide reanudar la misma alta.
    assert.deepEqual(await row(pool, 'crash-signup'), { user_id: null, reserved_by: signup.token, live: true });
    assert.equal(json(await login(b, account, 'crash-signup'), 403).error, busy);
    await pool.query("UPDATE pending_signups SET updated_at = now() - interval '1 hour' WHERE email_normalized = $1", [signup.email]);
    assert.equal(json(await b.call('POST', '/auth/signup/status', { body: signup.credentials })).status, 'ACTIVE');
    assert.equal(await owner(pool, 'crash-signup'), signup.userId);
    assert.equal(await vaults(pool, signup.userId), 1);
  });
});

test('pool real con max=10: 10 y 12 esperas no retienen clientes y otra sesión lee, entra y sale', { timeout: 300_000 }, async t => {
  await withClouds(async ({ pool, barriers, cloud }) => {
    const bystander = await seedAccount(pool, 'pool-bystander', 220);
    const groups = {};
    for (const [offset, count] of [[0, 10], [20, 12]]) {
      groups[count] = { kdf: [], telegram: [] };
      for (let i = 0; i < count; i++) {
        groups[count].kdf.push(await seedAccount(pool, `pool-kdf-${count}-${i}`, 300 + offset + i));
        groups[count].telegram.push(await seedWithoutVault(pool, `pool-telegram-${count}-${i}`, 400 + offset + i));
      }
    }
    const signups = 3;
    const a = await cloud('pool', { poolMax: 10 });
    assert.equal((await a.stats()).max, 10);

    async function whilePaused(prefix, count, requests) {
      const paused = barriers.hold(prefix);
      const pending = requests();
      assert.equal(pending.length, count);
      await paused.reach(pending, count);
      await noneBorrowed(a);
      assert.equal((await a.stats()).waiting, 0);
      const token = await signIn(a, bystander, 'pool-bystander');
      json(await a.call('POST', '/auth/sessions', { token }));
      json(await a.call('POST', '/events/ticket', { token }));
      json(await a.call('POST', '/auth/logout', { token }));
      await noneBorrowed(a);
      paused.release();
      const responses = await Promise.all(pending);
      for (const response of responses) assert.equal(response.status, 200, response.text);
    }

    for (const count of [10, 12]) {
      const { kdf, telegram } = groups[count];
      await whilePaused('kdf:usr_pool-kdf-', count, () => kdf.map(account => login(a, account, account.installation)));
      await whilePaused('telegram:usr_pool-telegram-', count, () => telegram.map(account => login(a, account, account.installation)));
      const flows = [];
      for (let i = 0; i < count; i++) flows.push(await startOAuth(a, `pool-oauth-${count}-${i}`, `pool-oauth-${count}-${i}`));
      await whilePaused('provider:pool-oauth-', count, () => flows.map(flow => flow.callback()));
      // X, en las dos esperas que rodean a su preparación. La transacción de esa preparación no espera nada externo.
      for (const step of ['x-profile', 'x-prepared']) {
        const xFlows = [];
        for (let i = 0; i < count; i++) {
          const id = `pool-${step}-${count}-${i}`;
          xFlows.push(await startOAuth(a, id, id, { provider: 'x' }));
        }
        await whilePaused(`${step}:pool-${step}-`, count, () => xFlows.map(flow => flow.callback()));
        const linked = await pool.query('SELECT 1 FROM account_installations WHERE installation_id LIKE $1 AND user_id IS NOT NULL',
          [`pool-${step}-${count}-%`]);
        assert.equal(linked.rowCount, count);
      }
      const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM account_installations WHERE installation_id LIKE $1 AND user_id IS NOT NULL",
        [`pool-oauth-${count}-%`]);
      assert.equal(n, count);
    }

    // Las activaciones conservan el cliente de su cerrojo hasta E5. Solo se mide: esto no es un PASS de R1.
    const activations = [];
    for (let i = 0; i < signups; i++) activations.push(await startSignup(a, `pool-signup-${i}`, `pool-signup-${i}`));
    const paused = barriers.hold('telegram:');
    const verifying = activations.map(signup => signup.verify());
    await paused.reach(verifying, signups);
    const { borrowed } = await a.stats();
    t.diagnostic(`activaciones detenidas en Telegram: ${signups}; clientes retenidos: ${borrowed} (límite hasta E5, sin PASS)`);
    paused.release();
    for (const response of await Promise.all(verifying)) assert.equal(json(response).status, 'ACTIVE');
  });
});

test('en los casos anteriores nadie escribió el estado heredado ni quedó ninguna reserva', async () => {
  await withAccountsPostgres(async ({ pool }) => {
    assert.deepEqual((await pool.query('SELECT state_key FROM runtime_compat_state')).rows, []);
    assert.deepEqual((await reservations(pool)).filter(id => !earlierReservations?.has(id)), []);
  });
});
