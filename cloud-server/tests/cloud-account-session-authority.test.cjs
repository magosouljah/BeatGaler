'use strict';

// E2b: el server.js real con el puerto de sesiones de PostgreSQL sobre un doble de `pg.Pool`. Conserva la cola, el espejo y
// la barrera heredados. Cubre las consultas por petición, la caída de la autoridad, la entrega tras confirmar, OAuth y SSE.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: turn } = require('node:timers/promises');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const hashOf = token => createHash('sha256').update(token).digest('hex');
const browser = { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' };
const installation = { beatgalerUserId: account.beatgalerUserId };
const loginBody = { email: account.email, password: account.password, ...installation };
const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
const down = async () => { throw new Error('fixture: PostgreSQL is down'); };

// Rutas de cada tipo: sin guarda propia, con varias guardas, núcleo, ciclo de vida, gestión, catálogo, pagos, SSE y sin handler.
const routes = [
  ['GET', '/plans/catalog'], ['GET', '/plans/me'], ['GET', '/catalog/v1/beats'], ['GET', '/billing/portal/availability'],
  ['GET', '/route-without-handler'], ['POST', '/auth/session'], ['POST', '/auth/account'], ['POST', '/auth/lifecycle/status'],
  ['POST', '/auth/sessions'], ['POST', '/auth/reauth'], ['POST', '/auth/oauth/disconnect'], ['POST', '/events/ticket'],
  ['POST', '/auth/oauth/start'], ['POST', '/image/fetch'],
];

test('PostgreSQL decide todas las sesiones en el Cloud compuesto', async t => {
  const pool = createSessionPoolDouble();
  const intervals = [];
  const opened = [];
  const originalSetInterval = globalThis.setInterval;
  const originalFetch = globalThis.fetch;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const json = (response, status) => {
        assert.equal(response.status, status, response.data);
        return JSON.parse(response.data);
      };
      const post = (route, headers = {}, body = {}) => send('POST', `/auth/${route}`, { headers, body });
      const signIn = async (own = {}) => {
        const { token } = json(await post('login', {}, { ...loginBody, ...own }), 200);
        return { token, hash: hashOf(token), headers: { authorization: `Bearer ${token}` } };
      };
      const webSignIn = async () => {
        const response = await post('login', browser, loginBody);
        const { csrf_token: csrf } = json(response, 200);
        const cookie = response.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ');
        return { hash: hashOf(cookie.match(/session=([^;]+)/)[1]), cookie, headers: { ...browser, cookie, 'x-beatgaler-csrf': csrf } };
      };
      const call = (method, url, headers) => send(method, url, { headers, ...(method === 'POST' && { body: installation }) });

      await t.test('una consulta de sesión por petición con credencial y ninguna sin ella', async () => {
        const desktop = await signIn();
        const web = await webSignIn();
        for (const [method, url] of routes) {
          for (const [kind, headers, expected] of [['bearer', desktop.headers, 1], ['cookie', web.headers, 1], ['anónima', browser, 0]]) {
            const before = pool.resolves;
            const response = await call(method, url, headers);
            assert.equal(pool.resolves - before, expected, `${kind} ${method} ${url}`);
            // Ninguna guarda posterior contradice el resultado compartido.
            if (expected) assert.doesNotMatch(response.data, /SESSION_|Session expired/, `${kind} ${method} ${url}`);
            assert.equal(pool.borrowed, 0);
          }
        }
        const before = pool.resolves;
        await post('login', { ...browser, cookie: web.cookie }, loginBody);
        assert.equal(pool.resolves, before, 'el login ignora la cookie incidental');
      });

      await t.test('con PG caído: 503 sin autorizar ni tocar cookies; el resto y Polar siguen su camino', async () => {
        const desktop = await signIn();
        const web = await webSignIn();
        const { 'x-beatgaler-csrf': _csrf, ...withoutCsrf } = web.headers;
        // Una respuesta anterior correcta no puede reutilizarse durante la caída.
        for (const { headers } of [desktop, web]) json(await post('account', headers), 200);
        const rows = new Map(pool.rows);
        pool.before.resolve = down;
        for (const [method, url] of [...routes, ['POST', '/auth/logout'], ['POST', '/auth/sessions/revoke-all'], ['POST', '/auth/password/change']]) {
          for (const headers of [desktop.headers, web.headers, withoutCsrf, { authorization: 'Bearer unknown' }]) {
            const response = await call(method, url, headers);
            assert.equal(json(response, 503).code, unavailable, `${method} ${url}`);
            assert.equal(response.headers['set-cookie'], undefined, `${method} ${url}`);
          }
        }
        assert.deepEqual(pool.rows, rows);
        const before = pool.resolves;
        json(await send('GET', '/plans/catalog'), 200);
        assert.equal((await send('GET', '/healthz')).status, 200);
        for (const headers of [web.headers, desktop.headers]) {
          const polar = await send('POST', '/webhooks/polar', { headers, body: {} });
          assert.notEqual(polar.status, 401);
          assert.doesNotMatch(polar.data, /SESSION_|CSRF_/);
        }
        assert.equal(pool.resolves, before);
        delete pool.before.resolve;
        // La misma credencial vuelve a valer: no quedó nada en memoria.
        json(await post('account', web.headers), 200);
      });

      await t.test('una revocación de otro proceso se aplica en la siguiente petición; un fallo no la deshace', async () => {
        const web = await webSignIn();
        const desktop = await signIn();
        json(await post('account', web.headers), 200);
        pool.rows.delete(web.hash);
        const rejected = await send('GET', '/plans/me', { headers: { ...browser, cookie: web.cookie } });
        assert.equal(json(rejected, 401).code, 'SESSION_INVALID');
        assert.equal(rejected.headers['set-cookie'].filter(value => value.includes('Max-Age=0')).length, 2);
        // Una escritura heredada (MFA) no la reinserta ni borra otras sesiones.
        json(await post('mfa/setup', desktop.headers), 200);
        assert.equal(pool.rows.has(web.hash), false);
        assert.equal(pool.rows.has(desktop.hash), true);
      });

      await t.test('CSRF sigue siendo obligatorio con la sesión vigente', async () => {
        const web = await webSignIn();
        for (const route of ['account', 'sessions', 'sessions/revoke-all', 'logout', 'oauth/start', 'password/change', 'account/delete']) {
          const denied = await post(route, { ...browser, cookie: web.cookie });
          assert.equal(json(denied, 403).code, 'CSRF_REQUIRED', route);
        }
        assert.equal(pool.rows.has(web.hash), true);
      });

      await t.test('logout responde tras el COMMIT; si es indeterminado: 503, cookies intactas y la instalación vinculada', async () => {
        const web = await webSignIn();
        pool.before.sessionCommit = down;
        const failed = await post('logout', web.headers, installation);
        assert.equal(json(failed, 503).code, unavailable);
        assert.equal(failed.headers['set-cookie'], undefined);
        assert.equal(pool.rows.has(web.hash), true);
        delete pool.before.sessionCommit;
        json(await send('POST', '/events/ticket', { headers: web.headers, body: installation }), 200);

        const committing = Promise.withResolvers();
        const release = Promise.withResolvers();
        pool.before.sessionCommit = () => { committing.resolve(); return release.promise; };
        let answered = false;
        const pending = post('logout', web.headers, installation).then(response => { answered = true; return response; });
        await committing.promise;
        await turn();
        assert.equal(answered, false);
        release.resolve();
        const done = await pending;
        delete pool.before.sessionCommit;
        json(done, 200);
        assert.equal(done.headers['set-cookie'].filter(value => value.includes('Max-Age=0')).length, 2);
        assert.equal(pool.rows.has(web.hash), false);
        const revocation = pool.statements.findLast(sql => sql.startsWith('UPDATE direct_capabilities'));
        assert.match(revocation, /auth_session_hash = \$2/, 'el módulo revoca las capacidades en el mismo COMMIT');
      });

      await t.test('OAuth: nada sale sin confirmar; el poll valida la sesión y conserva el resultado hasta entregarlo', async () => {
        const start = async () => {
          const started = json(await post('oauth/start', browser, { provider: 'google', ...installation }), 200);
          return { flowId: started.flow_id, callback: () => send('GET', '/auth/oauth/google/callback?' + new URLSearchParams({
            state: new URL(started.authorization_url).searchParams.get('state'), code: 'fixture-code',
          })) };
        };
        const poll = flowId => post('oauth/poll', browser, { flowId, ...installation });

        // Emisión indeterminada.
        const failing = await start();
        pool.before.sessionCommit = down;
        assert.equal((await failing.callback()).status, 503);
        delete pool.before.sessionCommit;
        const undelivered = await poll(failing.flowId);
        assert.equal(json(undelivered, 503).code, unavailable);
        assert.equal(undelivered.headers['set-cookie'], undefined);

        // PG caído durante el poll: el resultado se conserva y el siguiente lo entrega una sola vez.
        const flow = await start();
        const before = new Set(pool.rows.keys());
        assert.equal((await flow.callback()).status, 200);
        const issued = [...pool.rows.keys()].filter(hash => !before.has(hash));
        assert.equal(issued.length, 1);
        pool.before.resolve = down;
        const retained = await poll(flow.flowId);
        assert.equal(json(retained, 503).code, unavailable);
        assert.equal(retained.headers['set-cookie'], undefined);
        delete pool.before.resolve;
        const delivered = await poll(flow.flowId);
        assert.equal(json(delivered, 200).user.id, account.id);
        // Por nombre: la entrega también borra la cookie del flujo OAuth (X133).
        const cookie = delivered.headers['set-cookie'].find(line => line.startsWith('__Host-beatgaler_session=')).split(';', 1)[0];
        assert.equal(hashOf(cookie.split('=')[1]), issued[0]);
        assert.equal((await poll(flow.flowId)).status, 400, 'el flujo entregado ya no existe');

        // Dos polls simultáneos: solo uno entrega el resultado y el otro sigue pendiente.
        const raced = await start();
        assert.equal((await raced.callback()).status, 200);
        const reading = Promise.withResolvers();
        const answer = Promise.withResolvers();
        pool.before.resolve = () => { reading.resolve(); return answer.promise; };
        const winner = poll(raced.flowId);
        await reading.promise;
        const waiting = await poll(raced.flowId);
        assert.deepEqual(json(waiting, 200), { ok: true, pending: true });
        assert.equal(waiting.headers['set-cookie'], undefined);
        answer.resolve();
        const won = await winner;
        delete pool.before.resolve;
        assert.equal(json(won, 200).user.id, account.id);
        assert.ok(won.headers['set-cookie'].length);
        assert.equal((await poll(raced.flowId)).status, 400);

        // Sesión revocada entre el callback y el poll: no se entrega.
        const stale = await start();
        assert.equal((await stale.callback()).status, 200);
        pool.rows.clear();
        const denied = await poll(stale.flowId);
        assert.equal(json(denied, 400).error, 'OAuth sign-in request expired. Start again.');
        assert.equal(denied.headers['set-cookie'], undefined);
        assert.doesNotMatch(denied.data, /token/);
      });

      await t.test('SSE: el ticket y el stream dependen de la sesión', async () => {
        const ticketFor = async (session, own = installation) => {
          const { ticket } = json(await send('POST', '/events/ticket', { headers: session.headers, body: own }), 200);
          return `/events?${new URLSearchParams({ ticket, ...own })}`;
        };
        const redeem = async (session, own) => {
          const url = await ticketFor(session, own);
          return send('GET', url);
        };

        // El ticket se revalida al canjearlo.
        const revoked = await signIn();
        const url = await ticketFor(revoked);
        pool.rows.delete(revoked.hash);
        assert.equal(json(await send('GET', url), 401).code, 'SESSION_INVALID');
        const offline = await signIn();
        const offlineUrl = await ticketFor(offline);
        pool.before.resolve = down;
        assert.equal(json(await send('GET', offlineUrl), 503).code, unavailable);
        delete pool.before.resolve;
        assert.equal((await send('GET', offlineUrl)).status, 401, 'el ticket es de un solo uso');

        // Una revocación mientras se canjea el ticket también lo rechaza, aunque PG respondiera antes de esa revocación.
        const racing = await signIn();
        const racingUrl = await ticketFor(racing);
        const row = pool.rows.get(racing.hash);
        let first = true;
        pool.before.resolve = async () => {
          if (!first) return;
          first = false;
          await post('logout', racing.headers);
          pool.rows.set(racing.hash, row);
        };
        // La primera consulta es el canje; la del logout no vuelve a entrar.
        const raced = await send('GET', racingUrl);
        assert.equal(raced.status, 401, raced.data);
        delete pool.before.resolve;

        // Logout en este proceso: se cierra su stream, no el de otra sesión del mismo usuario en otra instalación. Los de la
        // instalación que el logout desvincula también se cierran (E3).
        const elsewhere = { beatgalerUserId: 'surviving-installation' };
        const closing = await signIn();
        const sharing = await signIn();
        const surviving = await signIn(elsewhere);
        const open = async (session, own) => {
          const count = opened.length;
          const stream = redeem(session, own);
          let early;
          void stream.then(response => { early = response; }, error => { early = error; });
          while (opened.length === count) {
            assert.equal(early, undefined, 'el stream no llegó a abrirse');
            await turn();
          }
          return { stream, check: intervals.at(-1) };
        };
        const closed = await open(closing);
        const shared = await open(sharing);
        const alive = await open(surviving, elsewhere);
        json(await post('logout', closing.headers, {}), 200);
        assert.match((await closed.stream).data, /event: ready/);
        assert.match((await shared.stream).data, /event: ready/);
        assert.equal(pool.rows.has(sharing.hash), true);
        let ended = false;
        void alive.stream.then(() => { ended = true; });
        await turn();
        assert.equal(ended, false);

        // Cada minuto: sigue abierto si la sesión está vigente y se cierra si otro proceso la revoca o PG falla.
        const queries = pool.resolves;
        alive.check();
        while (pool.resolves === queries) await turn();
        await turn();
        assert.equal(ended, false);
        pool.rows.delete(surviving.hash);
        alive.check();
        assert.equal((await alive.stream).status, 200);

        const broken = await open(await signIn());
        pool.before.resolve = down;
        broken.check();
        assert.equal((await broken.stream).status, 200);
        delete pool.before.resolve;

        // Si la comprobación anterior sigue pendiente después de un minuto, se cierra.
        const hung = await open(await signIn());
        pool.before.resolve = () => new Promise(() => {});
        hung.check();
        hung.check();
        assert.equal((await hung.stream).status, 200);
        delete pool.before.resolve;
      });

      await t.test('ninguna escritura heredada toca auth_sessions', () => {
        const writes = new Set(pool.statements.filter(sql => /^\s*(?:INSERT INTO|UPDATE|DELETE FROM) auth_sessions/.test(sql))
          .map(sql => sql.replace(/\s+/g, ' ').trim()));
        assert.deepEqual([...writes].sort(), [
          'DELETE FROM auth_sessions WHERE user_id = $1 AND session_key_hash = $2 RETURNING installation_id',
          "INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at, installation_id) VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '1 millisecond' * $3::double precision, $4)",
          'UPDATE auth_sessions SET installation_id = $3 WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()',
        ]);
      });
    }, {
      requestTimeoutMs: 10_000,
      prepare(stateDir) {
        Object.assign(process.env, {
          GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret', BEATGALER_OAUTH_PUBLIC_BASE: 'http://127.0.0.1',
          BEATGALER_AUTH_RATE_IP_MAX: '10000', BEATGALER_AUTH_RATE_ACCOUNT_MAX: '10000', BEATGALER_AUTH_RATE_TENANT_MAX: '10000',
          BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
        });
        const responses = new Map([
          ['https://oauth2.googleapis.com/token', { access_token: 'fixture-access' }],
          ['https://openidconnect.googleapis.com/v1/userinfo', { sub: 'google-subject', email: account.email, email_verified: true }],
        ]);
        globalThis.fetch = async url => {
          assert.ok(responses.has(String(url)), `unexpected fetch ${url}`);
          return Response.json(responses.get(String(url)));
        };
        // Comprobación de sesión cada 60 s y keepalive cada 25 s: la prueba ejecuta la primera sin esperar.
        globalThis.setInterval = (callback, ms, ...args) => {
          if (ms === 60_000) intervals.push(callback);
          if (ms === 25_000) opened.push(callback);
          return originalSetInterval(callback, ms, ...args);
        };
        restore = prepareSessionCutover(stateDir, { pool, barrier: true });
      },
      restoreState(stateDir) {
        const file = path.join(stateDir, 'accounts-data.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        data.users[0].providers = { google: { id: 'google-subject', email: account.email } };
        fs.writeFileSync(file, JSON.stringify(data));
      },
    });
  } finally {
    globalThis.setInterval = originalSetInterval;
    globalThis.fetch = originalFetch;
    restore?.();
  }
});
