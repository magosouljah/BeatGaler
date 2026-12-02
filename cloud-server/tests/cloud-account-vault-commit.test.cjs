'use strict';

// E4c: el server.js real con el puerto de PostgreSQL sobre un doble de `pg.Pool`. PostgreSQL decide el vault de cada cuenta:
// la memoria, el espejo y el delta no lo contienen. Las carreras con bloqueos reales están en identity-vaults-cloud.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
const { createMasterDouble } = require('./helpers/master-double.cjs');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const down = async () => { throw new Error('fixture: PostgreSQL is down'); };
const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
const browser = { 'x-beatgaler-client': 'web' };
const busy = 'This installation is already being claimed by another authenticated flow. Try again.';
// Ninguna tiene vault al arrancar, salvo la de la composición. Todas pueden entrar también con Google.
const people = Object.fromEntries(['first', 'down', 'unsaved', 'uncertain', 'google', 'mixed', 'gone', 'stale']
  .map(name => [name, { id: `usr_${name}`, email: `${name}@example.test`, name }]));

test('PostgreSQL decide el vault de cada cuenta en el Cloud compuesto', async t => {
  const deleted = new Set();
  const pool = createSessionPoolDouble({ userExists: id => !deleted.has(id) });
  // `search` y `send` se esperan dentro de esa operación de MASTER.
  const telegram = { search: null, send: null, searches: 0, sent: [], groups: new Map() };
  const express = require('express');
  const originalSend = express.response.send;
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings = [];
  let responses = 0;
  let stateDir;
  let runtime;
  let restore;
  console.warn = (...args) => { if (String(args[0]).startsWith('[storage]')) warnings.push(args); else originalWarn(...args); };
  try {
    await withCloud(async (_app, send) => {
      const json = (response, status = 200) => {
        assert.equal(response.status, status, response.data);
        return JSON.parse(response.data);
      };
      const post = (route, body = {}, headers = {}) => send('POST', route, { headers, body });
      const login = (user, headers) => post('/auth/login',
        { email: user.email, password: account.password, beatgalerUserId: `install-${user.id}` }, headers);
      const signIn = async user => ({ authorization: `Bearer ${json(await login(user)).token}` });
      const accounts = () => fs.readFileSync(path.join(stateDir, 'accounts-data.json'), 'utf8');
      const sentTo = user => telegram.sent.filter(id => id === user.id).length;
      // Como si nunca hubiera tenido vault, intento ni grupo.
      const forget = user => {
        for (const map of [pool.vaults, pool.attempts, telegram.groups]) map.delete(user.id);
        telegram.sent = telegram.sent.filter(id => id !== user.id);
      };
      const hold = name => {
        const entered = Promise.withResolvers();
        const released = Promise.withResolvers();
        telegram[name] = async () => { entered.resolve(); await released.promise; };
        return {
          async reach(request) {
            await Promise.race([entered.promise, request.then(response => assert.fail(`respondió antes: ${response.data}`))]);
            assert.equal(pool.borrowed, 0, `cliente retenido durante ${name}`);
          },
          release() { telegram[name] = null; released.resolve(); },
        };
      };
      const startOAuth = async (installationId, subject) => {
        const started = json(await post('/auth/oauth/start', { provider: 'google', beatgalerUserId: installationId }));
        const query = new URLSearchParams({ state: new URL(started.authorization_url).searchParams.get('state'), code: subject });
        return {
          callback: () => send('GET', `/auth/oauth/google/callback?${query}`),
          poll: () => post('/auth/oauth/poll', { flowId: started.flow_id }),
        };
      };

      await t.test('login: intento confirmado antes de enviar, MASTER sin clientes y COMMIT del vault antes de responder', async () => {
        const { first } = people;
        const sending = hold('send');
        const committing = Promise.withResolvers();
        const release = Promise.withResolvers();
        pool.before.assign = () => { committing.resolve(); return release.promise; };
        const before = responses;
        const request = login(first);
        await sending.reach(request);
        assert.equal(pool.attempts.get(first.id).created_chat_id, null);
        sending.release();
        await Promise.race([committing.promise, request.then(result => assert.fail(`respondió antes: ${result.data}`))]);
        await turn();
        assert.equal(responses, before, 'responde con el COMMIT pendiente');
        assert.equal(pool.vaults.has(first.id), false);
        release.resolve();
        assert.equal(json(await request).user.storage_ready, true);
        delete pool.before.assign;
        assert.equal(pool.vaults.get(first.id).telegram_chat_id, pool.attempts.get(first.id).created_chat_id);
        assert.equal(sentTo(first), 1);
      });

      await t.test('cada lector usa el vault que devuelve PostgreSQL, sin consultas extra ni copias locales', async () => {
        const headers = await signIn(account);
        const reauthToken = async () => json(await post('/auth/reauth', { password: account.password }, headers)).reauth_token;
        const original = pool.vaults.get(account.id);
        const installationId = `install-${account.id}`;
        const flow = await startOAuth(installationId, 'composition-subject');
        assert.equal((await flow.callback()).status, 200);
        const status = async () => json(await send('GET', '/telegram/connect/status', { headers }));
        const exported = async () => json(await post('/auth/account/export', { reauthToken: await reauthToken() }, headers))
          .export.linked_installations[0];
        const costs = {};
        const cost = async (name, request) => {
          const before = pool.statements.length;
          const result = await request();
          costs[name] = pool.statements.length - before;
          return result;
        };

        // Como `rebind-chat`: otro proceso cambia la fila confirmada.
        pool.vaults.set(account.id, { telegram_chat_id: '-1002223334445', title: 'Nuevo', created_at: new Date(9) });
        const { connected_at: connectedAt, ...moved } = await cost('status', status);
        assert.equal(connectedAt, pool.installations.get(installationId).linked_at.getTime());
        assert.deepEqual(moved, {
          connected: true, reachable: false, telegram_username: account.username, telegram_user_id: '-1002223334445',
          beatgaler_account_id: account.id, beatgaler_username: account.username,
          storage_ready: true, storage_chat_id: '-1002223334445', storage_chat_title: 'Nuevo',
        });
        assert.deepEqual(await exported(),
          { installation_id: installationId, storage_chat_id: -1002223334445, storage_chat_title: 'Nuevo' });
        for (const [name, request] of Object.entries({
          account: () => post('/auth/account', {}, headers),
          session: () => post('/auth/session', { beatgalerUserId: installationId }, headers),
          poll: flow.poll,
          login: () => login(account),
        })) assert.equal(json(await cost(name, request)).user.storage_ready, true, name);
        assert.deepEqual(json(await cost('start', () => post('/telegram/connect/start', {}, headers))),
          { connected: true, storage_ready: true, manager_only: true });
        // account, start y status: la consulta de la sesión. session y poll: esa consulta y su vínculo. login: suma `read`.
        // X140 (main): el vínculo lee antes el dueño (si es nueva, cuenta el cupo); session y login lo consultan además
        // para reservar el pool (N3). S1: login cierra en la misma transacción las sesiones sobrantes.
        assert.deepEqual(costs, { status: 1, account: 1, session: 11, poll: 10, login: 13, start: 1 });

        // Sin título se usa el nombre. Sin vault, cada campo conserva su tipo, y ninguna copia lo sustituye.
        pool.vaults.set(account.id, { telegram_chat_id: '-1002223334445', title: null, created_at: new Date(9) });
        assert.equal((await status()).storage_chat_title, account.username);
        pool.vaults.delete(account.id);
        const empty = await status();
        assert.deepEqual([empty.telegram_user_id, empty.storage_chat_id, empty.storage_chat_title, empty.storage_ready],
          [null, null, account.username, false]);
        assert.equal(json(await post('/auth/account', {}, headers)).user.storage_ready, false);
        assert.equal(json(await post('/telegram/connect/start', {}, headers), 409).error,
          'Sign in to BeatGaler to prepare private cloud storage.');
        assert.deepEqual(await exported(),
          { installation_id: installationId, storage_chat_id: null, storage_chat_title: account.username });
        assert.equal(sentTo(account), 0, 'leer nunca crea');
        // Sin vault, /auth/session lo vuelve a leer antes de buscar. Aquí adopta: suma esa lectura y las 8 sentencias de `assign`.
        telegram.groups.set(account.id, { botApiChatId: Number(original.telegram_chat_id), title: original.title });
        const reads = () => pool.statements.filter(sql => / FROM vaults AS v WHERE/.test(sql)).length;
        const readsBefore = reads();
        json(await cost('session sin vault', () => post('/auth/session', { beatgalerUserId: installationId }, headers)));
        assert.deepEqual([reads() - readsBefore, costs['session sin vault'] - costs.session], [1, 9]);
        telegram.groups.delete(account.id);
        pool.vaults.set(account.id, original);
      });

      await t.test('con PG caído al leer o guardar el vault: 503 estable, sin cookies y sin Telegram o sin repetir el envío', async () => {
        const user = people.down;
        const refused = async request => {
          const response = await request;
          assert.deepEqual(json(response, 503), { error: 'Session validation is temporarily unavailable.', code: unavailable });
          assert.equal(response.headers['set-cookie'], undefined);
        };
        const { searches } = telegram;
        pool.before.vault = down;
        await refused(login(user, browser));
        delete pool.before.vault;
        assert.equal(telegram.searches, searches, 'un error de PG no es «sin vault»');
        pool.before.begin = down;
        await refused(login(user, browser));
        delete pool.before.begin;
        assert.deepEqual([sentTo(user), pool.attempts.has(user.id)], [0, false]);

        // Con sesión, tampoco. La credencial se conserva y el siguiente intento funciona.
        const headers = await signIn(user);
        forget(user);
        const restoreSession = () => post('/auth/session', { beatgalerUserId: `install-${user.id}` }, { ...browser, ...headers });
        pool.before.begin = down;
        await refused(restoreSession());
        delete pool.before.begin;
        assert.equal(json(await restoreSession()).user.storage_ready, true);
        assert.equal(sentTo(user), 1);

        // El grupo ya existe y `assign` falla dos veces: lo guarda sin otro envío.
        const { unsaved } = people;
        let failures = 2;
        pool.before.assign = async () => { if (failures-- > 0) await down(); };
        assert.equal(json(await login(unsaved)).user.storage_ready, true);
        delete pool.before.assign;
        assert.equal(sentTo(unsaved), 1);
      });

      await t.test('una creación incierta falla siempre igual, sin otro envío, hasta encontrar el grupo', async () => {
        const { uncertain, google } = people;
        telegram.send = async () => {
          throw Object.assign(new Error('Telegram MASTER create deadline exceeded.'), { creationOutcome: 'uncertain' });
        };
        const attempts = [await login(uncertain, browser)];
        telegram.send = null;
        attempts.push(await login(uncertain, browser), await login(uncertain, browser));
        for (const response of attempts) {
          const { request_id: requestId, ...body } = json(response, 503);
          assert.equal(typeof requestId, 'string');
          assert.deepEqual(body, {
            error: 'Authentication service is temporarily unavailable. Please try again.', code: 'AUTH_SERVICE_UNAVAILABLE',
          });
          assert.equal(response.headers['set-cookie'], undefined);
        }
        assert.equal(sentTo(uncertain), 1);
        assert.equal(warnings.filter(([text]) => text.includes('still unresolved')).length, 2);
        telegram.groups.set(uncertain.id, { botApiChatId: -1009998887776, title: 'Encontrado' });
        json(await login(uncertain));
        assert.equal(pool.vaults.get(uncertain.id).telegram_chat_id, '-1009998887776');
        assert.equal(pool.attempts.get(uncertain.id).created_chat_id, null);
        assert.equal(sentTo(uncertain), 1);

        // OAuth conserva su 400.
        pool.attempts.set(google.id, { attempt_id: 'another', created_chat_id: null });
        const flow = await startOAuth('install-oauth', 'google-subject');
        const refused = await flow.callback();
        assert.equal(refused.status, 400);
        assert.match(refused.data, /BeatGaler sign-in failed.*has not been confirmed yet/s);
        assert.deepEqual(json(await flow.poll(), 400),
          { error: 'A previous creation of this private storage has not been confirmed yet.' });
        assert.equal(sentTo(google), 0);
        assert.equal(warnings.flat().some(text => /usr_|-100\d/.test(text)), false, 'los avisos no llevan datos');
      });

      await t.test('OAuth pierde su reserva mientras esperan un login y una sesión: solo falla OAuth, con un solo envío', async () => {
        const { mixed } = people;
        const headers = await signIn(mixed);
        forget(mixed);
        const searching = hold('search');
        const flow = await startOAuth('install-mixed-oauth', 'mixed-subject');
        const callback = flow.callback();
        await searching.reach(callback);
        const reads = () => pool.statements.filter(sql => / FROM vaults AS v WHERE/.test(sql)).length;
        const { searches } = telegram;
        const before = reads();
        const waiting = [login(mixed), post('/auth/session', { beatgalerUserId: 'install-mixed' }, headers)];
        const deadline = Date.now() + 10_000;
        while (reads() < before + 2 && Date.now() < deadline) await turn();
        assert.equal(reads(), before + 2);
        assert.equal(telegram.searches, searches, 'ambas esperan al mismo cliente de MASTER');
        pool.installations.set('install-mixed-oauth', { reserved_by: 'signup:rival', reserved_until: Date.now() + 60_000 });
        searching.release();
        const refused = await callback;
        assert.equal(refused.status, 403, refused.data);
        assert.ok(refused.data.includes(busy));
        for (const response of await Promise.all(waiting)) assert.equal(json(response).user.storage_ready, true);
        assert.equal(sentTo(mixed), 1);
        assert.equal(telegram.searches, searches + 1, 'OAuth no envió: lo hizo otra búsqueda, la de quienes esperaban');
      });

      await t.test('una cuenta borrada durante Telegram no recibe vault ni sesión, y su intento se conserva', async () => {
        const { gone } = people;
        const sending = hold('send');
        const rows = pool.rows.size;
        const request = login(gone, browser);
        await sending.reach(request);
        deleted.add(gone.id);
        sending.release();
        const refused = await request;
        assert.equal(json(refused, 401).error, 'Invalid email or password.');
        assert.equal(refused.headers['set-cookie'], undefined);
        assert.deepEqual([pool.vaults.has(gone.id), pool.rows.size, sentTo(gone)], [false, rows, 1]);
        assert.equal(pool.attempts.has(gone.id), true);
      });

      await t.test('ni el espejo ni un guardado del núcleo llevan un vault; si uno llega, falla antes de cambiar nada', async () => {
        assert.deepEqual(JSON.parse(accounts()).users
          .filter(user => user.storageChatId || user.storageChatTitle || user.storageCreatedAt), []);
        const headers = await signIn(people.stale);
        const assigned = structuredClone(pool.vaults.get(people.stale.id));
        const file = path.join(stateDir, 'accounts-data.json');
        const before = accounts();
        const statements = pool.statements.length;
        for (const change of [{ storageChatId: '-1001' }, { storageChatTitle: 'x' }, { storageCreatedAt: 1 }]) {
          const users = JSON.parse(before).users.map(user => (user.id === people.stale.id
            ? { ...user, ...change, email: 'changed@example.test' } : user));
          for (const target of [file, `${file}.tmp`]) {
            assert.throws(() => fs.writeFileSync(target, JSON.stringify({ users })), { code: 'LEGACY_VAULT_WRITE_BLOCKED' });
          }
          assert.throws(() => fs.renameSync(`${file}.tmp`, file), /temp state is missing/);
          assert.throws(() => runtime.saveAuthSnapshot({ users }), { code: 'LEGACY_VAULT_WRITE_BLOCKED' });
        }
        assert.equal(accounts(), before);
        await runtime.flush();
        assert.equal(pool.statements.length, statements, 'no llega a SQL');
        // La base del delta tampoco cambió, así que el siguiente guardado no deshace ningún correo. Y nunca toca el vault.
        json(await post('/auth/mfa/setup', {}, headers));
        await runtime.flush();
        assert.deepEqual(pool.statements.slice(statements).filter(sql => /^(?:INSERT INTO|UPDATE) (?:users|vaults)/.test(sql)), []);
        assert.deepEqual(pool.vaults.get(people.stale.id), assigned);
        assert.deepEqual(pool.statements.filter(sql => /vaults/.test(sql) && /DO UPDATE|^UPDATE vaults|^DELETE FROM vaults/.test(sql)), []);
        assert.deepEqual(pool.statements.filter(sql => /control_plane_flush_quarantine/.test(sql)), []);
        assert.equal(pool.borrowed, 0);

        // El filtro quita una cuenta borrada y ocultaría su vault: se comprueba el guardado completo antes de filtrar.
        const { first } = people;
        const [lifecycle] = [...fs[Symbol.for('beatgaler.accountLifecyclePersistenceFilter')].runtimes]
          .filter(candidate => candidate.api.state.postgresAuthority);
        lifecycle.api.state.deletedUserIds.add(first.id);
        json(await post('/auth/mfa/setup', {}, headers)); // Otro guardado: la copia virtual ya no contiene la cuenta borrada.
        await runtime.flush();
        const filtered = accounts();
        const saved = pool.statements.length;
        const users = [...JSON.parse(filtered).users.map(user => (user.id === people.stale.id
          ? { ...user, email: 'changed@example.test' } : user)), { id: first.id, username: first.name, storageChatId: '-1001' }];
        assert.equal(JSON.parse(filtered).users.some(user => user.id === first.id), false);
        assert.throws(() => fs.writeFileSync(`${file}.tmp`, JSON.stringify({ users })), { code: 'LEGACY_VAULT_WRITE_BLOCKED' });
        assert.throws(() => fs.renameSync(`${file}.tmp`, file), /temp state is missing/);
        await runtime.flush();
        assert.deepEqual([accounts(), pool.statements.length], [filtered, saved]);

        // Solo el guardado virtual de este runtime tiene esa regla. Un archivo JSON de otro directorio conserva su vault.
        const elsewhere = fs.mkdtempSync(path.join(stateDir, 'other-'));
        const foreign = path.join(elsewhere, 'accounts-data.json.tmp');
        const legacy = { users: [{ id: 'usr_json', username: 'json', storageChatId: '-1001' }], sessions: {} };
        assert.doesNotThrow(() => fs.writeFileSync(foreign, JSON.stringify(legacy)), 'un guardado JSON ajeno no cambia');
        assert.deepEqual(JSON.parse(fs.readFileSync(foreign, 'utf8')).users.find(user => user.id === 'usr_json'), legacy.users[0]);
        // Y el error de un temporal ajeno sigue siendo el suyo.
        const missing = path.join(elsewhere, 'missing', 'accounts-data.json.tmp');
        assert.throws(() => fs.writeFileSync(missing, JSON.stringify(legacy)), { code: 'ENOENT' });
      });
    }, {
      requestTimeoutMs: 20_000,
      prepare(directory) {
        stateDir = directory;
        Object.assign(process.env, {
          GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret', BEATGALER_OAUTH_PUBLIC_BASE: 'http://127.0.0.1',
          BEATGALER_AUTH_RATE_IP_MAX: '10000', BEATGALER_AUTH_RATE_ACCOUNT_MAX: '10000', BEATGALER_AUTH_RATE_TENANT_MAX: '10000',
          BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
        });
        globalThis.fetch = async (url, init = {}) => {
          if (String(url) === 'https://oauth2.googleapis.com/token') {
            return Response.json({ access_token: new URLSearchParams(init.body).get('code') });
          }
          assert.equal(String(url), 'https://openidconnect.googleapis.com/v1/userinfo');
          const sub = init.headers.Authorization.slice('Bearer '.length);
          return Response.json({ sub, email: `${sub}@oauth.example.test`, email_verified: true, name: sub });
        };
        restore = prepareSessionCutover(directory, {
          pool,
          onRuntime(value) {
            runtime = value;
            const master = require('../master-storage');
            master.masterStorageReady = () => true;
            let groups = 0;
            master.createPrivateUserStorageGroup = createMasterDouble({
              async search(id) {
                telegram.searches += 1;
                await telegram.search?.();
                return telegram.groups.get(id);
              },
              async send(id, title) {
                telegram.sent.push(id);
                const group = { botApiChatId: -(1003000000000 + ++groups), title };
                await telegram.send?.();
                telegram.groups.set(id, group);
                return group;
              },
            });
            // Sin la barrera global: podría ocultar un `await` ausente.
            express.response.send = function observedSend(body) {
              if (this.req.path === '/auth/login') responses += 1;
              return originalSend.call(this, body);
            };
          },
        });
      },
      restoreState(directory) {
        const file = path.join(directory, 'accounts-data.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const [main] = data.users;
        main.providers = { google: { id: 'composition-subject' } };
        data.users.push(...Object.values(people).map(({ id, email, name }) => ({
          ...main, id, email, username: name, providers: { google: { id: `${name}-subject` } },
          storageChatId: null, storageChatTitle: null, storageCreatedAt: null,
        })));
        fs.writeFileSync(file, JSON.stringify(data));
      },
    });
  } finally {
    console.warn = originalWarn;
    express.response.send = originalSend;
    globalThis.fetch = originalFetch;
    restore?.();
  }
});
