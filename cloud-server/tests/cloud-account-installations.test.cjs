'use strict';

// E3b: el server.js real con el puerto de PostgreSQL sobre un doble de `pg.Pool`. PostgreSQL decide el dueño de cada
// instalación y nadie guarda el estado heredado. Las carreras con bloqueos reales están en identity-installations-cloud.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const diagnostics = require('node:diagnostics_channel');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: turn } = require('node:timers/promises');
const test = require('node:test');
const { COOKIE_PREFIX } = require('../oauth-browser-binding');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
const { createMasterDouble } = require('./helpers/master-double.cjs');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const hashOf = token => createHash('sha256').update(token).digest('hex');
const down = async () => { throw new Error('fixture: PostgreSQL is down'); };
const unavailable = 'SESSION_AUTHORITY_UNAVAILABLE';
const otherAccount = 'This installation belongs to another BeatGaler account.';
const busy = 'This installation is already being claimed by another authenticated flow. Try again.';
// `other` ya tiene almacenamiento. Las demás lo crean la primera vez que entran.
const other = { id: 'usr_other', email: 'other@example.test' };
const noVault = number => ({ id: `usr_no_vault_${number}`, email: `no-vault-${number}@example.test` });

test('PostgreSQL decide el dueño de cada instalación en el Cloud compuesto', async t => {
  const pool = createSessionPoolDouble();
  const hooks = {}; // `kdf`, `fetch` (código), `profile` (identidad) y `telegram` se esperan dentro de cada operación lenta.
  const groups = [];
  const responses = [];
  const track = ({ response }) => responses.push(response);
  const originalFetch = globalThis.fetch;
  let providerFetch; // El doble del proveedor, sin el parche de fetch.
  const kdf = require('../password-kdf');
  const originalVerify = kdf.verifyPasswordCredential;
  const realNow = Date.now;
  let skew = 0;
  let stateDir;
  let restore;
  diagnostics.subscribe('http.server.request.start', track);
  Date.now = () => realNow() + skew;
  try {
    await withCloud(async (_app, send) => {
      const json = (response, status = 200) => {
        assert.equal(response.status, status, response.data);
        return JSON.parse(response.data);
      };
      const post = (route, body = {}, headers = {}, options = {}) => send('POST', route, { headers, body, ...options });
      const login = (email, installationId, options) => post('/auth/login',
        { email, password: account.password, beatgalerUserId: installationId }, {}, options);
      const signIn = async (email, installationId) => {
        const { token } = json(await login(email, installationId));
        return { hash: hashOf(token), headers: { authorization: `Bearer ${token}` } };
      };
      const accounts = () => fs.readFileSync(path.join(stateDir, 'accounts-data.json'), 'utf8');
      const ownerOf = id => pool.installations.get(id)?.user_id;
      const linkTo = (id, userId) => pool.installations.set(id, { user_id: userId, linked_at: new Date() });
      const startOAuth = async (installationId, subject, { headers, body } = {}) => {
        const started = json(await post('/auth/oauth/start', { provider: 'google', beatgalerUserId: installationId, ...body }, headers));
        const query = new URLSearchParams({ state: new URL(started.authorization_url).searchParams.get('state'), code: subject });
        return {
          flowId: started.flow_id,
          callback: options => send('GET', `/auth/oauth/google/callback?${query}`, options),
          poll: auth => post('/auth/oauth/poll', { flowId: started.flow_id, beatgalerUserId: 'ignored' }, auth),
        };
      };
      // Detiene una operación lenta. `reach` espera a que una petición llegue a ella y comprueba que nadie retiene clientes.
      const pause = name => {
        const entered = Promise.withResolvers();
        const released = Promise.withResolvers();
        hooks[name] = () => { entered.resolve(); return released.promise; };
        return {
          async reach(request) {
            await Promise.race([entered.promise, request.then(response => assert.fail(`respondió antes: ${response.data}`))]);
            assert.equal(pool.borrowed, 0, `cliente retenido durante ${name}`);
          },
          release() { delete hooks[name]; released.resolve(); },
        };
      };
      // El cliente deja la petición cuando ya está en la pausa, por mucho que tarde en llegar. Espera a que el servidor lo
      // sepa. Si no llega, la prueba falla con su plazo y libera la pausa, para no detener las peticiones siguientes.
      const abandon = async (slow, start) => {
        const before = responses.length;
        const client = new AbortController();
        const request = start({ signal: client.signal });
        const failed = assert.rejects(request, { name: 'AbortError' });
        failed.catch(() => {});
        try {
          await slow.reach(request);
        } catch (error) {
          slow.release();
          throw error;
        }
        client.abort();
        const [response] = responses.slice(before);
        await Promise.all([failed, response.destroyed || once(response, 'close')]);
      };

      await t.test('/auth/session espera el COMMIT del vínculo antes de responder', async () => {
        const session = await signIn(account.email, account.beatgalerUserId);
        const committing = Promise.withResolvers();
        const release = Promise.withResolvers();
        pool.before.sessionCommit = () => { committing.resolve(); return release.promise; };
        let answered = false;
        const response = post('/auth/session', { beatgalerUserId: 'resumed' }, session.headers)
          .then(result => { answered = true; return result; });
        await Promise.race([committing.promise, response.then(() => assert.fail('respondió sin iniciar COMMIT'))]);
        await turn();
        assert.equal(answered, false);
        assert.equal(ownerOf('resumed'), undefined);
        release.resolve();
        json(await response);
        delete pool.before.sessionCommit;
        assert.equal(ownerOf('resumed'), account.id);
        assert.equal(pool.rows.get(session.hash).installation_id, 'resumed');
      });

      await t.test('coste en SQL de cada ruta', async () => {
        const cost = async request => {
          const before = pool.statements.length;
          const response = await request();
          json(response);
          return [pool.statements.length - before, response];
        };
        const [loginCost, response] = await cost(() => login(account.email, 'cost'));
        const { token } = JSON.parse(response.data);
        const headers = { authorization: `Bearer ${token}` };
        const costs = { login: loginCost };
        for (const [name, request] of Object.entries({
          'login con la propia': () => login(account.email, 'cost'),
          'restaurar la propia': () => post('/auth/session', { beatgalerUserId: 'cost' }, headers),
          'restaurar otra': () => post('/auth/session', { beatgalerUserId: 'cost-2' }, headers),
          ticket: () => post('/events/ticket', {}, headers),
          start: () => post('/telegram/connect/start', {}, headers),
          status: () => send('GET', '/telegram/connect/status', { headers }),
          disconnect: () => post('/telegram/disconnect', {}, headers),
          logout: () => post('/auth/logout', {}, headers),
        })) [costs[name]] = await cost(request);
        assert.deepEqual(costs, {
          login: 15, 'login con la propia': 13, 'restaurar la propia': 11, 'restaurar otra': 14,
          ticket: 1, start: 1, status: 1, disconnect: 9, logout: 11,
        });
      });

      await t.test('status conserva tipos y textos, con los datos de la cuenta; disconnect y los dos 403', async () => {
        const session = await signIn(account.email, 'status');
        const linkedAt = pool.installations.get('status').linked_at.getTime();
        const status = json(await send('GET', '/telegram/connect/status', { headers: session.headers }));
        assert.deepEqual(status, {
          connected: true, reachable: false, telegram_username: account.username, telegram_user_id: '-1001234567890',
          beatgaler_account_id: account.id, beatgaler_username: account.username, connected_at: linkedAt,
          storage_ready: true, storage_chat_id: '-1001234567890', storage_chat_title: 'Vault de prueba',
        });
        assert.equal(Number.isSafeInteger(status.connected_at), true);

        // La instalación que pide el cliente no sustituye a la de su sesión.
        linkTo('foreign', other.id);
        json(await post('/telegram/disconnect', { beatgalerUserId: 'foreign' }, session.headers));
        assert.equal(ownerOf('foreign'), other.id);
        assert.equal(ownerOf('status'), undefined);
        assert.equal(json(await post('/telegram/disconnect', {}, session.headers), 403).error,
          'This installation is not authorized for the signed-in account.');
        pool.rows.get(session.hash).installation_id = null;
        assert.equal(json(await post('/events/ticket', { beatgalerUserId: 'foreign' }, session.headers), 403).error,
          'This session is not bound to an authorized BeatGaler installation. Sign in again.');
      });

      await t.test('un fallo de PG nunca es «sin dueño»: 503, sin cookies ni cambios', async () => {
        const session = await signIn(account.email, 'stable');
        linkTo('of-other', other.id);
        const snapshot = () => [structuredClone([...pool.rows]), structuredClone([...pool.installations])];
        const before = snapshot();
        const web = { 'x-beatgaler-client': 'web' };
        pool.before.owner = down;
        for (const [route, body, headers] of [
          ['/auth/login', { email: account.email, password: account.password, beatgalerUserId: 'of-other' }],
          ['/auth/register', { email: 'new@example.test', beatgalerUserId: 'of-other' }],
          ['/auth/session', { beatgalerUserId: 'of-other' }, session.headers],
          ['/auth/oauth/start', { provider: 'google', beatgalerUserId: 'of-other' }],
        ]) {
          const response = await post(route, body, { ...web, ...headers });
          json(response, 503);
          assert.equal(response.headers['set-cookie'], undefined, route);
        }
        delete pool.before.owner;
        pool.before.sessionCommit = down;
        for (const [route, body] of [['/auth/session', { beatgalerUserId: 'stable' }], ['/telegram/disconnect', {}], ['/auth/logout', {}]]) {
          const response = await post(route, body, { ...web, ...session.headers });
          assert.equal(json(response, 503).code, unavailable, route);
          assert.equal(response.headers['set-cookie'], undefined, route);
        }
        const failed = await post('/auth/login', { email: account.email, password: account.password, beatgalerUserId: 'new-link' }, web);
        assert.equal(json(failed, 503).code, unavailable);
        assert.equal(failed.headers['set-cookie'], undefined);
        assert.doesNotMatch(failed.data, /token/);
        delete pool.before.sessionCommit;
        assert.deepEqual(snapshot(), before);
      });

      await t.test('quien pierde la carrera del login recibe su 403 después del KDF, sin vínculo ni sesión', async () => {
        const slow = pause('kdf');
        const loser = login(account.email, 'raced');
        await slow.reach(loser);
        linkTo('raced', other.id);
        const rows = pool.rows.size;
        slow.release();
        assert.equal(json(await loser, 403).error, otherAccount);
        assert.equal(pool.rows.size, rows);
        assert.equal(ownerOf('raced'), other.id);

        pool.installations.set('reserved', { reserved_by: 'signup:1', reserved_until: Date.now() + 60_000 });
        assert.equal(json(await login(account.email, 'reserved'), 403).error, busy);
        assert.equal(json(await login(account.email, '  '), 400).error, 'beatgalerUserId is required.');
        // El mismo usuario puede entrar dos veces a la vez. Los espacios no forman parte del ID.
        for (const response of await Promise.all([login(account.email, 'twice'), login(account.email, ' twice ')])) json(response);
        assert.equal(ownerOf('twice'), account.id);
      });

      await t.test('login y /auth/session no retienen clientes en la espera; si el cliente se va, no vinculan', async () => {
        const session = await signIn(account.email, 'session-base');
        for (const [name, installationId, start] of [
          ['kdf', 'gone-kdf', options => login(account.email, 'gone-kdf', options)],
          ['telegram', 'gone-telegram', options => login(noVault(1).email, 'gone-telegram', options)],
        ]) {
          const rows = pool.rows.size;
          const slow = pause(name);
          await abandon(slow, start);
          const links = () => pool.statements.filter(sql => sql.startsWith('INSERT INTO account_installations')).length;
          const before = links();
          slow.release();
          for (let i = 0; i < 50; i++) await turn();
          assert.equal(links(), before, 'no intenta vincular');
          assert.equal(pool.rows.size, rows);
          assert.equal(ownerOf(installationId), undefined);
        }
        // Con el cliente presente, la misma espera termina bien. También al restaurar una sesión sin almacenamiento.
        const telegram = pause('telegram');
        const request = login(noVault(2).email, 'kept');
        await telegram.reach(request);
        telegram.release();
        json(await request);
        assert.equal(ownerOf('kept'), noVault(2).id);

        // Al restaurar una sesión de una cuenta sin almacenamiento, igual. Ambos intentos crean el grupo.
        for (const [number, gone] of [[3, true], [4, false]]) {
          const user = noVault(number);
          const installationId = `restored-${number}`;
          pool.rows.set(session.hash, { ...pool.rows.get(session.hash), user_id: user.id });
          const slow = pause('telegram');
          const resume = options => post('/auth/session', { beatgalerUserId: installationId }, session.headers, options);
          if (gone) {
            await abandon(slow, resume);
            slow.release();
            for (let i = 0; i < 50; i++) await turn();
          } else {
            const pending = resume();
            await slow.reach(pending);
            slow.release();
            json(await pending);
          }
          assert.equal(groups.at(-1), user.id);
          assert.equal(ownerOf(installationId), gone ? undefined : user.id);
        }
      });

      await t.test('OAuth: sin clientes durante el proveedor ni Telegram; cerrar HTTP no libera la reserva', async () => {
        const flow = await startOAuth('oauth-new', 'new-subject');
        const token = `oauth:${flow.flowId}`;
        const provider = pause('fetch');
        await abandon(provider, flow.callback);
        assert.equal(pool.installations.get('oauth-new').reserved_by, token, 'cerrar la conexión no libera');
        assert.equal(json(await login(account.email, 'oauth-new'), 403).error, busy);

        // La reserva se renueva justo antes de Telegram, que tampoco retiene clientes.
        const entered = Promise.withResolvers();
        const released = Promise.withResolvers();
        hooks.telegram = () => { entered.resolve(); return released.promise; };
        const until = pool.installations.get('oauth-new').reserved_until;
        skew += 1000;
        provider.release();
        await entered.promise;
        delete hooks.telegram;
        assert.ok(pool.installations.get('oauth-new').reserved_until > until);
        assert.equal(pool.borrowed, 0);
        released.resolve();
        const deadline = realNow() + 5000;
        while (ownerOf('oauth-new') === undefined && realNow() < deadline) await turn();
        assert.ok(ownerOf('oauth-new'), 'el flujo termina sin su cliente HTTP');
        const delivered = json(await flow.poll());
        assert.equal(ownerOf('oauth-new'), delivered.user.id);
        assert.equal(pool.rows.get(hashOf(delivered.token)).installation_id, 'oauth-new');
      });

      await t.test('OAuth: una reserva perdida detiene el flujo antes de Telegram; al final nunca sobrescribe', async () => {
        let callback;
        const rival = { reserved_by: 'signup:rival', reserved_until: Date.now() + 60_000 };
        const loseReservation = async (id, flow, lose) => {
          const created = groups.length;
          callback = flow.callback();
          await lose();
          const stopped = await callback;
          assert.equal(stopped.status, 403, stopped.data);
          assert.ok(stopped.data.includes(busy));
          assert.equal(groups.length, created, 'no se crea el grupo');
          assert.equal(pool.installations.get(id), rival, 'no libera ni cambia la reserva ajena');
        };
        // Otro flujo la ocupa en cualquiera de las dos esperas del proveedor: no cambia ninguna cuenta.
        for (const step of ['fetch', 'profile']) {
          const id = `oauth-lost-${step}`;
          const lost = await startOAuth(id, `${id}-subject`);
          const before = accounts();
          const provider = pause(step);
          await loseReservation(id, lost, async () => {
            await provider.reach(callback);
            pool.installations.set(id, rival);
            provider.release();
          });
          assert.equal(accounts(), before, 'sin cuenta ni proveedor');
          assert.equal(json(await lost.poll(), 403).error, busy);

          // Conectar un proveedor a una cuenta existente, igual.
          const { headers } = await signIn(noVault(1).email, `${id}-link`);
          const { reauth_token: reauthToken } = json(await post('/auth/reauth', { password: account.password }, headers));
          json(await post('/telegram/disconnect', {}, headers));
          const linking = await startOAuth(`${id}-link`, `${id}-link-subject`, { headers, body: { reauthToken } });
          const unchanged = accounts();
          const slow = pause(step);
          await loseReservation(`${id}-link`, linking, async () => {
            await slow.reach(callback);
            pool.installations.set(`${id}-link`, rival);
            slow.release();
          });
          assert.equal(accounts(), unchanged, 'sin proveedor nuevo');
        }

        // Si la pierde mientras se guarda la cuenta, la segunda renovación evita Telegram.
        const saved = await startOAuth('oauth-saved', 'saved-subject');
        await loseReservation('oauth-saved', saved, async () => {
          hooks.providerCommit = () => pool.installations.set('oauth-saved', rival);
        });
        assert.ok(accounts().includes('saved-subject'), 'la cuenta ya se había guardado (E5)');

        // Telegram tarda más que el plazo y otra cuenta vincula la instalación.
        const late = await startOAuth('oauth-late', 'late-subject');
        const telegram = pause('telegram');
        callback = late.callback();
        await telegram.reach(callback);
        linkTo('oauth-late', other.id);
        const rows = pool.rows.size;
        telegram.release();
        const refused = await callback;
        assert.equal(refused.status, 403);
        assert.ok(refused.data.includes(otherAccount));
        assert.equal(ownerOf('oauth-late'), other.id);
        assert.equal(pool.rows.size, rows, 'sin sesión');
        assert.equal(json(await late.poll(), 403).error, otherAccount);

        // Un fallo de PG al renovar también lo detiene, como indisponibilidad y sin crear nada.
        const unchanged = accounts();
        const broken = await startOAuth('oauth-broken', 'broken-subject');
        const waiting = pause('fetch');
        callback = broken.callback();
        await waiting.reach(callback);
        const groupsBefore = groups.length;
        pool.before.renew = down;
        waiting.release();
        const failed = await callback;
        delete pool.before.renew;
        assert.equal(failed.status, 503, failed.data);
        assert.equal(groups.length, groupsBefore);
        assert.equal(accounts(), unchanged);
        assert.equal(json(await broken.poll(), 503).code, unavailable);
      });

      await t.test('OAuth: sin renovación, sin contexto o con la reserva perdida tras preparar, el núcleo no cambia nada', async () => {
        const refusals = {
          // El parche de fetch renueva y, después, la petición se queda sin renovación.
          'sin-renovacion': [503, (_id, req) => { req.beatgalerRenewInstallation = async () => { delete req.beatgalerRenewInstallation; }; }],
          // Alguien sustituyó fetch: el proveedor responde sin pasar por el parche.
          'sin-parche': [503, () => { globalThis.fetch = providerFetch; }],
          // La reserva se pierde entre la renovación del parche y el núcleo.
          perdida: [403, (id, req) => {
            const renew = req.beatgalerRenewInstallation;
            req.beatgalerRenewInstallation = async () => {
              req.beatgalerRenewInstallation = renew;
              pool.installations.set(id, { reserved_by: 'signup:rival', reserved_until: Date.now() + 60_000 });
            };
          }],
        };
        const patched = globalThis.fetch;
        for (const [name, [status, change]] of Object.entries(refusals)) {
          for (const linking of [false, true]) {
            const id = `required-${name}-${linking ? 'link' : 'new'}`;
            let options;
            if (linking) {
              const { headers } = await signIn(noVault(1).email, id);
              const { reauth_token: reauthToken } = json(await post('/auth/reauth', { password: account.password }, headers));
              json(await post('/telegram/disconnect', {}, headers));
              options = { headers, body: { reauthToken } };
            }
            const flow = await startOAuth(id, `${id}-subject`, options);
            const before = [accounts(), groups.length, pool.rows.size];
            hooks.fetch = () => { delete hooks.fetch; change(id, responses.at(-1).req); };
            let response;
            try {
              response = await flow.callback();
            } finally {
              globalThis.fetch = patched;
            }
            assert.equal(response.status, status, `${id}: ${response.data}`);
            assert.deepEqual([accounts(), groups.length, pool.rows.size], before, `${id}: sin cuenta, proveedor, grupo ni sesión`);
            assert.equal(ownerOf(id), undefined);
          }
        }
        // Tampoco quedó nada en memoria: el siguiente guardado escribe todas las cuentas.
        assert.equal((await (await startOAuth('required-none', 'allowed-subject')).callback()).status, 200);
        assert.ok(accounts().includes('allowed-subject'));
        assert.doesNotMatch(accounts(), /required-/);
      });

      await t.test('OAuth: si PG falla al reservar, 503; el flujo ha terminado y otro nuevo funciona al recuperarse', async () => {
        const failed = await startOAuth('oauth-recovered', 'recovered-subject');
        pool.before.reserve = down;
        assert.equal((await failed.callback()).status, 503);
        delete pool.before.reserve;
        assert.equal((await failed.callback()).status, 400, 'state es de un solo uso');
        const ended = await failed.poll({ 'x-beatgaler-client': 'web' });
        assert.equal(json(ended, 400).error, 'OAuth sign-in request expired. Start again.');
        assert.equal(ended.headers['set-cookie'], undefined);
        const next = await startOAuth('oauth-recovered', 'recovered-subject');
        assert.equal((await next.callback()).status, 200);
        // X133: la entrega borra la cookie del flujo y lo termina; otra recogida ya no lo encuentra.
        const delivered = await next.poll({ 'x-beatgaler-client': 'web' });
        assert.equal(json(delivered).user.id, ownerOf('oauth-recovered'));
        assert.match(String(delivered.headers['set-cookie']), new RegExp(`${COOKIE_PREFIX}\\w+=; [^,]*Max-Age=0`));
        assert.equal(json(await next.poll(), 400).error, 'OAuth sign-in request expired. Start again.');
      });

      await t.test('disconnect y logout no quitan el vínculo si otra petición movió la sesión a otra instalación', async () => {
        for (const [route, status] of [['/telegram/disconnect', 403], ['/auth/logout', 200]]) {
          const session = await signIn(account.email, 'moved-from');
          const sharing = await signIn(account.email, 'moved-from');
          // La petición ya leyó la sesión en `moved-from`. Antes de obtener el bloqueo del usuario, se mueve.
          pool.before.userLock = async () => {
            delete pool.before.userLock;
            linkTo('moved-to', account.id);
            pool.rows.get(session.hash).installation_id = 'moved-to';
          };
          const response = await post(route, {}, { 'x-beatgaler-client': 'web', ...session.headers });
          const body = json(response, status);
          if (status === 403) {
            assert.equal(body.error, 'This installation is not authorized for the signed-in account.');
            assert.equal(response.headers['set-cookie'], undefined);
          }
          assert.equal(pool.rows.has(session.hash), status === 403, 'logout cierra la sesión igualmente');
          assert.deepEqual([ownerOf('moved-from'), ownerOf('moved-to')], [account.id, account.id]);
          json(await post('/events/ticket', {}, sharing.headers));
        }
      });

      await t.test('SSE: un ticket ya emitido da 403 cuando su sesión deja de estar autorizada en la instalación', async () => {
        const session = await signIn(account.email, 'sse');
        const { ticket } = json(await post('/events/ticket', {}, session.headers));
        json(await post('/telegram/disconnect', {}, session.headers));
        linkTo('sse', other.id);
        // Un stream abierto no terminaría: la espera acotada lo convierte en una aserción.
        const refused = await send('GET', `/events?${new URLSearchParams({ ticket, beatgalerUserId: 'sse' })}`, { timeoutMs: 2000 })
          .catch(error => assert.fail(`el stream se abrió sin autorización: ${error.message}`));
        assert.equal(json(refused, 403).error, 'This installation is not authorized for the signed-in account.');
        assert.equal(pool.rows.has(session.hash), true);
      });

      await t.test('poll: rechaza un vínculo ajeno, no retiene clientes y decide el plazo una vez, justo antes de vincular', async () => {
        const flow = await startOAuth('poll-foreign', 'returning-subject');
        assert.equal((await flow.callback()).status, 200);
        assert.equal(ownerOf('poll-foreign'), other.id);
        // Su dueño la desconecta y otra cuenta la vincula antes del poll (defecto 2).
        linkTo('poll-foreign', account.id);
        const sessionsBefore = pool.rows.size;
        const refused = await flow.poll();
        assert.equal(json(refused, 403).error, otherAccount);
        assert.doesNotMatch(refused.data, /token/);
        assert.equal(ownerOf('poll-foreign'), account.id);
        // X144 (main): la sesión nueva que no se entrega no queda abierta.
        assert.equal(pool.rows.size, sessionsBefore - 1);

        // Sin respuesta de PG al vincular, el resultado se conserva.
        const retried = await startOAuth('poll-retried', 'returning-subject');
        assert.equal((await retried.callback()).status, 200);
        pool.before.sessionCommit = down;
        assert.equal(json(await retried.poll(), 503).code, unavailable);
        delete pool.before.sessionCommit;
        assert.equal(json(await retried.poll()).user.id, other.id);

        // Vence durante la consulta de la sesión: 400, y no vincula una instalación que quedó libre.
        const late = await startOAuth('poll-late', 'returning-subject');
        assert.equal((await late.callback()).status, 200);
        pool.installations.delete('poll-late');
        const reading = Promise.withResolvers();
        const answer = Promise.withResolvers();
        pool.before.resolve = () => { reading.resolve(); return answer.promise; };
        const pending = late.poll();
        await reading.promise;
        assert.equal(pool.borrowed, 0);
        delete pool.before.resolve;
        skew += 10 * 60_000;
        // La sesión del resultado sigue vigente: solo vence el flujo.
        for (const row of pool.rows.values()) row.expires_at = new Date(Date.now() + 60_000);
        answer.resolve();
        const response = await pending;
        assert.equal(json(response, 400).error, 'OAuth sign-in request expired. Start again.');
        assert.doesNotMatch(response.data, /token/);
        assert.equal(ownerOf('poll-late'), undefined);

        // Vence durante el COMMIT del vínculo: ya se decidió, así que entrega el resultado.
        const linked = await startOAuth('poll-linked', 'returning-subject');
        assert.equal((await linked.callback()).status, 200);
        pool.before.sessionCommit = async () => {
          delete pool.before.sessionCommit;
          skew += 10 * 60_000;
          for (const row of pool.rows.values()) row.expires_at = new Date(Date.now() + 60_000);
        };
        assert.equal(json(await linked.poll()).user.id, other.id);
        assert.equal(ownerOf('poll-linked'), other.id);
      });

      await t.test('conectar un proveedor exige la sesión iniciadora también al vincular la instalación', async () => {
        const start = async (installationId, user) => {
          const session = await signIn(user.email, installationId);
          const { reauth_token: reauthToken } = json(await post('/auth/reauth', { password: account.password }, session.headers));
          return { session, flow: await startOAuth(installationId, `${installationId}-subject`, { headers: session.headers, body: { reauthToken } }) };
        };
        const good = await start('link-good', noVault(1));
        assert.equal((await good.flow.callback()).status, 200);
        assert.deepEqual(json(await good.flow.poll()), { ok: true, pending: true });
        const linked = json(await good.flow.poll(good.session.headers));
        assert.deepEqual([linked.linked, linked.user.id], [true, noVault(1).id]);

        // La sesión se revoca después de X126, mientras se guarda el proveedor. El vínculo la vuelve a comprobar.
        const revoked = await start('link-revoked', noVault(2));
        hooks.providerCommit = () => pool.rows.delete(revoked.session.hash);
        const link = pool.installations.get('link-revoked');
        const refused = await revoked.flow.callback();
        assert.equal(hooks.providerCommit, undefined, 'la revocación ocurrió dentro del callback');
        assert.equal(refused.status, 400, refused.data);
        assert.match(refused.data, /sign-in failed/);
        assert.equal(pool.installations.get('link-revoked'), link, 'el vínculo no cambió');
      });

      await t.test('la exportación conserva tipos; si PG falla, no gasta la reautenticación', async () => {
        const session = await signIn(account.email, 'export');
        const { reauth_token: reauthToken } = json(await post('/auth/reauth', { password: account.password }, session.headers));
        const { query } = pool;
        pool.query = (sql, values) => (/^SELECT i\.installation_id/.test(sql) ? down() : query(sql, values));
        assert.equal(json(await post('/auth/account/export', { reauthToken }, session.headers), 503).code, unavailable);
        pool.query = query;
        const { export: exported } = json(await post('/auth/account/export', { reauthToken }, session.headers));
        assert.deepEqual(exported.linked_installations.find(entry => entry.installation_id === 'export'), {
          installation_id: 'export', storage_chat_id: -1001234567890, storage_chat_title: 'Vault de prueba',
        });
        assert.deepEqual(exported.linked_installations.map(entry => entry.installation_id).sort(),
          [...pool.installations].filter(([, row]) => row.user_id === account.id).map(([id]) => id).sort());
      });

      await t.test('nadie guarda el estado heredado, y el archivo de guardas no contiene sesiones', () => {
        assert.deepEqual(pool.statements.filter(sql => /runtime_compat_state|pg_(?:try_)?advisory/.test(sql)
          && sql !== 'SELECT pg_advisory_xact_lock($1::integer, $2::integer)'), []);
        const file = path.join(stateDir, 'cloud-data.json');
        const before = fs.readFileSync(file, 'utf8');
        for (const target of [file, `${file}.tmp`]) {
          assert.throws(() => fs.writeFileSync(target, '{"linkedAccounts":{}}'), { code: 'CONTROL_PLANE_PHYSICAL_WRITE_BLOCKED' });
        }
        assert.equal(fs.readFileSync(file, 'utf8'), before);
        assert.deepEqual(JSON.parse(before), { beatTopics: { 'kept:1': { messageThreadId: 1 } } });
        assert.deepEqual(fs.readdirSync(stateDir).filter(name => name.startsWith('cloud-data')), []);
        const guards = JSON.parse(fs.readFileSync(path.join(stateDir, 'authz-session-bindings.json'), 'utf8'));
        assert.deepEqual(Object.keys(guards).filter(key => !key.startsWith('oauth')), []);
        assert.equal(pool.borrowed, 0);
      });
    }, {
      requestTimeoutMs: 15_000,
      prepare(directory) {
        stateDir = directory;
        Object.assign(process.env, {
          GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret', BEATGALER_OAUTH_PUBLIC_BASE: 'http://127.0.0.1',
          BEATGALER_AUTH_RATE_IP_MAX: '10000', BEATGALER_AUTH_RATE_ACCOUNT_MAX: '10000', BEATGALER_AUTH_RATE_TENANT_MAX: '10000',
          BEATGALER_AUTH_FAILURE_DELAY_MS: '0',
        });
        kdf.verifyPasswordCredential = async (...args) => {
          const verified = await originalVerify(...args);
          await hooks.kdf?.();
          return verified;
        };
        providerFetch = globalThis.fetch = async (url, init = {}) => {
          if (String(url) === 'https://oauth2.googleapis.com/token') {
            const code = new URLSearchParams(init.body).get('code');
            await hooks.fetch?.();
            return Response.json({ access_token: code });
          }
          assert.equal(String(url), 'https://openidconnect.googleapis.com/v1/userinfo');
          await hooks.profile?.();
          const sub = init.headers.Authorization.slice('Bearer '.length);
          const email = sub === 'returning-subject' ? other.email : `${sub}@example.test`;
          return Response.json({ sub, email, email_verified: true, name: sub });
        };
        restore = prepareSessionCutover(directory, {
          pool, barrier: true, initialPersistent: { beatTopics: { 'kept:1': { messageThreadId: 1 } } },
          beforeProviderWrite() {
            const { providerCommit } = hooks;
            delete hooks.providerCommit;
            providerCommit?.();
          },
          onRuntime() {
            const master = require('../master-storage');
            master.masterStorageReady = () => true;
            master.createPrivateUserStorageGroup = createMasterDouble({ async send(accountId) {
              groups.push(accountId);
              const botApiChatId = -(1002000000000 + groups.length);
              await hooks.telegram?.();
              return { botApiChatId };
            } });
          },
        });
      },
      restoreState(directory) {
        const file = path.join(directory, 'accounts-data.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const [main] = data.users;
        data.users.push(
          { ...main, ...other, username: 'other', providers: { google: { id: 'returning-subject', email: other.email } } },
          ...[1, 2, 3, 4].map(number => ({
            ...main, ...noVault(number), username: `no-vault-${number}`, providers: {},
            storageChatId: null, storageChatTitle: null, storageCreatedAt: null,
          })),
        );
        fs.writeFileSync(file, JSON.stringify(data));
      },
    });
  } finally {
    diagnostics.unsubscribe('http.server.request.start', track);
    Date.now = realNow;
    kdf.verifyPasswordCredential = originalVerify;
    globalThis.fetch = originalFetch;
    restore?.();
  }
});
