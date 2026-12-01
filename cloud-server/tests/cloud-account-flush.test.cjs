'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud } = require('./helpers/composition-postgres-bridge.cjs');
const { createPostgresSessionPort } = require('../identity-store');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const loginBody = { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId };
const browser = { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1', host: '127.0.0.1' };
const persistenceError = { error: 'Control-plane persistence unavailable. Request was not acknowledged.' };

function fakePersistence(initial) {
  let nextFlush;
  let poisoned;
  let staged = structuredClone(initial);
  let durable = structuredClone(initial);
  return {
    saveAuthSnapshot(auth) { staged.auth = auth; },
    savePersistentSnapshot(persistent) { staged.persistent = persistent; },
    async flush() {
      if (poisoned) throw poisoned;
      const gate = nextFlush && nextFlush.skip-- > 0 ? undefined : nextFlush;
      if (gate) {
        nextFlush = undefined;
        gate.enter();
        try {
          await gate.released;
        } catch (error) {
          if (gate.poisonOnFailure) poisoned = error;
          throw error;
        }
      }
      durable = structuredClone(staged);
    },
    // `skip`: flush previos que pasan sin retenerse. El login hace uno antes de emitir y la barrera otro al responder.
    holdNextFlush({ poisonOnFailure = false, skip = 0 } = {}) {
      const entered = Promise.withResolvers();
      const released = Promise.withResolvers();
      nextFlush = { enter: entered.resolve, released: released.promise, poisonOnFailure, skip };
      return { entered: entered.promise, commit: released.resolve, fail: released.reject };
    },
    staged: () => staged,
    durable: () => durable,
  };
}

function sessionFromCookies(response) {
  const cookies = response.headers['set-cookie'].map(value => value.split(';', 1)[0]);
  const token = cookies.find(value => value.startsWith('__Host-beatgaler_session=')).split('=')[1];
  return {
    hash: createHash('sha256').update(token).digest('hex'),
    headers: { ...browser, cookie: cookies.join('; '), 'x-beatgaler-csrf': cookies[1].split('=')[1] },
  };
}

function installFakeCutover(stateDir, { pool, sends, errors, sessionResponses, onInstall }) {
  const cutover = require('../control-plane-cutover-runtime');
  const prepareCutover = cutover.prepareControlPlaneCutover;
  const { installExpressDurabilityBarrier } = require('../control-plane-json-compat');
  const bridge = preparePostgresBridgeForJsonCloud();
  let restorePersistence;
  cutover.prepareControlPlaneCutover = async options => {
    const config = await prepareCutover(options);
    const express = require('express');
    const authPath = path.join(stateDir, 'accounts-data.json');
    const initialAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const initialPersistent = {};
    const runtime = fakePersistence({ auth: initialAuth, persistent: initialPersistent });
    const uninstallJson = bridge.install({
      fsModule: fs, runtime, authPath, persistentPath: path.join(stateDir, 'cloud-data.json'),
      initialAuth, initialPersistent,
      saveInstallations: (_previous, persistent) => runtime.savePersistentSnapshot(persistent),
    });
    const originalSend = express.response.send;
    const originalJson = express.response.json;
    express.response.json = function observedJson(body) {
      // Un runtime envenenado convierte también el rechazo de sesión en un 503.
      if (this.req.path === '/auth/sessions') sessionResponses.push([this.statusCode, body.code]);
      return originalJson.call(this, body);
    };
    express.response.send = function observedSend(body) {
      sends.push(this.req.path);
      return originalSend.call(this, body);
    };
    const uninstallBarrier = installExpressDurabilityBarrier(express, runtime, {
      logger: { error: (...args) => errors.push(args.at(-1)) },
    });
    restorePersistence = () => {
      uninstallBarrier();
      express.response.send = originalSend;
      express.response.json = originalJson;
      uninstallJson();
      delete fs[Symbol.for('beatgaler.accountLifecyclePersistenceFilter')];
    };
    onInstall(runtime);
    return {
      ...config, readIdentity: uninstallJson.readIdentity, writeIdentityInstallations: uninstallJson.commitInstallations,
      identitySessions: createPostgresSessionPort({ pool, flush: () => runtime.flush() }),
    };
  };
  return () => {
    bridge.restore();
    restorePersistence?.();
    cutover.prepareControlPlaneCutover = prepareCutover;
  };
}

test('Barrera de persistencia en mutaciones HTTP de cuenta', async t => {
  const pool = createSessionPoolDouble();
  // Ninguna instantánea heredada contiene sesiones (E2).
  const noLegacySessions = () => {
    for (const view of [runtime.staged(), runtime.durable()]) assert.deepEqual(view.auth.sessions ?? {}, {});
  };
  const sends = [];
  const errors = [];
  const sessionResponses = [];
  let runtime;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const post = (route, headers = browser, body = {}) => send('POST', '/auth/' + route, { headers, body });
      async function whileFlushing(route, headers, body, inspect, error, flushOptions) {
        const gate = runtime.holdNextFlush(flushOptions);
        const count = sends.length;
        const response = post(route, headers, body);
        try {
          await Promise.race([gate.entered, response.then(() => assert.fail('La respuesta salió sin iniciar flush'))]);
          assert.equal(sends.length, count, 'La respuesta salió antes de completar flush');
          inspect();
        } finally {
          if (error) gate.fail(new Error(error));
          else gate.commit();
          await response;
        }
        return response;
      }

      await t.test('Login emite la sesión después de persistir la instalación y responde tras confirmar ambas', async () => {
        const login = await whileFlushing('login', browser, loginBody, () => {
          assert.equal(pool.rows.size, 0, 'la emisión espera lo heredado');
          assert.equal(pool.borrowed, 0, 'sin retener un cliente');
          assert.equal(runtime.durable().persistent.linkedAccounts?.[account.beatgalerUserId], undefined);
          assert.equal(runtime.staged().persistent.linkedAccounts[account.beatgalerUserId].beatgalerAccountId, account.id);
        });
        assert.equal(login.status, 200);
        assert.deepEqual(login.headers['set-cookie'].map(value => value.split('=', 1)[0]),
          ['__Host-beatgaler_session', '__Host-beatgaler_csrf']);
        assert.match(login.headers['set-cookie'][1], /^__Host-beatgaler_csrf=[^;]+;/);
        const { hash } = sessionFromCookies(login);
        assert.equal(pool.rows.get(hash).user_id, account.id);
        assert.equal(runtime.durable().persistent.linkedAccounts[account.beatgalerUserId].beatgalerAccountId, account.id);
        noLegacySessions();
      });

      await t.test('Login con el flush previo fallido responde 503 y no emite ninguna sesión', async () => {
        const before = new Map(pool.rows);
        const login = await whileFlushing('login', browser, loginBody, () => {
          assert.deepEqual(pool.rows, before);
        }, 'fake login write failed');
        assert.equal(login.status, 503);
        assert.equal(JSON.parse(login.data).code, 'SESSION_AUTHORITY_UNAVAILABLE');
        assert.equal(login.headers['set-cookie'], undefined);
        assert.deepEqual(pool.rows, before);
        noLegacySessions();
      });

      await t.test('Login con la barrera fallida responde 503 sin cookies: la sesión queda confirmada, pero nadie recibe el token', async () => {
        const before = pool.rows.size;
        const login = await whileFlushing('login', browser, loginBody, () => {
          assert.equal(pool.rows.size, before + 1, 'el COMMIT de la sesión precede a la respuesta');
        }, 'fake barrier write failed', { skip: 1 });
        assert.equal(login.status, 503);
        assert.match(login.headers['content-type'], /^application\/json\b/);
        assert.deepEqual(JSON.parse(login.data), persistenceError);
        assert.equal(login.headers['set-cookie'], undefined);
        assert.deepEqual(errors, ['fake barrier write failed']);
        noLegacySessions();
      });

      await t.test('Un 503 de MFA setup omite el secreto y deja el alta pendiente solo en la vista virtual', async () => {
        const { headers } = sessionFromCookies(await post('login', browser, loginBody));
        const durableBefore = runtime.durable();
        const setup = await whileFlushing('mfa/setup', headers, {}, () => {
          assert.match(runtime.staged().auth.users[0].pendingMfaSecret, /^[A-Z2-7]+$/);
          assert.equal(runtime.durable().auth.users[0].pendingMfaSecret, undefined);
        }, 'fake MFA write failed');
        assert.equal(setup.status, 503);
        assert.deepEqual(JSON.parse(setup.data), persistenceError);
        assert.equal(setup.headers['set-cookie'], undefined);
        assert.match(runtime.staged().auth.users[0].pendingMfaSecret, /^[A-Z2-7]+$/);
        assert.deepEqual(runtime.durable(), durableBefore);
        assert.equal(errors.at(-1), 'fake MFA write failed');
      });

      await t.test('Logout con flush fallido responde 503 y la revocación ya está confirmada en PostgreSQL', async () => {
        const { hash, headers } = sessionFromCookies(await post('login', browser, loginBody));
        const durableBefore = runtime.durable();
        assert.equal(pool.rows.get(hash).user_id, account.id);
        const logout = await whileFlushing('logout', headers, { beatgalerUserId: account.beatgalerUserId }, () => {
          assert.equal(pool.rows.has(hash), false);
          assert.equal(runtime.staged().persistent.linkedAccounts[account.beatgalerUserId], undefined);
          assert.deepEqual(runtime.durable(), durableBefore);
        }, 'fake logout write failed');
        assert.equal(logout.status, 503);
        assert.deepEqual(JSON.parse(logout.data), persistenceError);
        assert.equal(logout.headers['set-cookie'], undefined);
        assert.deepEqual(runtime.durable(), durableBefore);
        assert.equal(errors.at(-1), 'fake logout write failed');
        // El fallo heredado no revive la fila.
        assert.equal(pool.rows.has(hash), false);
        const replay = await post('sessions', headers);
        assert.equal(replay.status, 401);
        assert.equal(JSON.parse(replay.data).code, 'SESSION_INVALID');
        noLegacySessions();
      });

      await t.test('Logout confirmado limpia las cookies de sesión y CSRF', async () => {
        const { hash, headers } = sessionFromCookies(await post('login', browser, loginBody));
        assert.equal(pool.rows.get(hash).user_id, account.id);
        const logout = await post('logout', headers, { beatgalerUserId: account.beatgalerUserId });
        assert.equal(logout.status, 200);
        assert.deepEqual(logout.headers['set-cookie'].map(value => value.split('; ').slice(0, 3)), [
          ['__Host-beatgaler_session=', 'Path=/', 'Max-Age=0'],
          ['__Host-beatgaler_csrf=', 'Path=/', 'Max-Age=0'],
        ]);
        assert.equal(pool.rows.has(hash), false);
      });

      await t.test('Logout con runtime envenenado conserva las cookies y la sesión queda revocada en PostgreSQL', async () => {
        const { hash, headers } = sessionFromCookies(await post('login', browser, loginBody));
        const durableBefore = runtime.durable();
        assert.equal(pool.rows.get(hash).user_id, account.id);
        const failure = 'fake poisoned runtime';
        const setup = await whileFlushing('mfa/setup', headers, {}, () => {
          assert.match(runtime.staged().auth.users[0].pendingMfaSecret, /^[A-Z2-7]+$/);
        }, failure, { poisonOnFailure: true });
        assert.equal(setup.status, 503);

        const logout = await post('logout', headers, { beatgalerUserId: account.beatgalerUserId });
        assert.equal(logout.status, 503);
        assert.deepEqual(JSON.parse(logout.data), persistenceError);
        assert.equal(logout.headers['set-cookie'], undefined);
        assert.equal(errors.at(-1), failure);
        assert.equal(pool.rows.has(hash), false);

        const replay = await post('sessions', headers);
        assert.deepEqual(sessionResponses.at(-1), [401, 'SESSION_INVALID']);
        assert.equal(replay.status, 503);
        assert.equal(replay.headers['set-cookie'], undefined);
        assert.equal(errors.at(-1), failure);
        assert.deepEqual(runtime.durable(), durableBefore);

        // Con veneno no se emiten sesiones: el flush previo falla antes de pedir un cliente.
        const before = new Map(pool.rows);
        const blocked = await post('login', browser, loginBody);
        assert.equal(blocked.status, 503);
        assert.equal(blocked.headers['set-cookie'], undefined);
        assert.deepEqual(pool.rows, before);
        noLegacySessions();
      });
    }, {
      requestTimeoutMs: 10_000,
      prepare(dir) {
        restore = installFakeCutover(dir, { pool, sends, errors, sessionResponses, onInstall: value => { runtime = value; } });
      },
    });
  } finally {
    restore?.();
  }
});

test('Un flush fallido destruye una respuesta cuyas cabeceras ya salieron', async () => {
  const { installExpressDurabilityBarrier } = require('../control-plane-json-compat');
  const failure = new Error('fake write failed after headers');
  const destroyed = Promise.withResolvers();
  const express = { response: { send() { assert.fail('No se puede volver a enviar una respuesta iniciada'); } } };
  const uninstall = installExpressDurabilityBarrier(express, { flush: () => Promise.reject(failure) }, {
    logger: { error() {} },
  });
  try {
    express.response.send.call({ headersSent: true, destroy: destroyed.resolve }, 'success');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await Promise.race([destroyed.promise, Promise.resolve(null)]), failure);
  } finally {
    uninstall();
  }
});
