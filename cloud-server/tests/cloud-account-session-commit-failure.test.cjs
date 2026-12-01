'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

// M7.5n-n4a-r (R3) y E2: si el COMMIT de la sesión falla o su resultado es indeterminado, ningún camino entrega el token.
// La respuesta es 503 SESSION_AUTHORITY_UNAVAILABLE, sin cookies. El fallo solo afecta a esa petición: la cola heredada
// no queda envenenada y el siguiente login funciona.
test('Login whose session COMMIT fails never delivers a token or cookie and does not poison the legacy queue', async () => {
  const pool = createSessionPoolDouble();
  const handlerBodies = [];
  const express = require('express');
  const originalSend = express.response.send;
  let runtime;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const login = headers => send('POST', '/auth/login', {
        headers, body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      // Tras un fallo de red en el COMMIT, el testigo no acredita nada: el resultado es indeterminado.
      pool.before.sessionCommit = async () => { throw new Error('fake COMMIT failure'); };
      for (const headers of [{}, { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' }]) {
        handlerBodies.length = 0;
        const failed = await login(headers);
        assert.equal(failed.status, 503);
        assert.equal(JSON.parse(failed.data).code, 'SESSION_AUTHORITY_UNAVAILABLE');
        assert.doesNotMatch(failed.data, /COMMIT|"token"/);
        assert.equal(failed.headers['set-cookie'], undefined);
        const handlerBody = handlerBodies.find(item => item.path === '/auth/login');
        assert.ok(handlerBody, 'the login handler responded');
        assert.equal(handlerBody.status, 503);
        assert.doesNotMatch(handlerBody.body, /"token"|csrf_token|beatgaler_session/);
        assert.equal(handlerBody.cookies, undefined, 'the login handler set cookies for the uncommitted session');
      }
      assert.equal(pool.rows.size, 0);
      assert.equal(runtime.poisoned, null, 'the session failure must not poison the legacy queue');

      delete pool.before.sessionCommit;
      const recovered = await login({});
      assert.equal(recovered.status, 200, recovered.data);
      assert.equal(pool.rows.size, 1);
    }, {
      prepare(stateDir) {
        restore = prepareSessionCutover(stateDir, {
          pool,
          barrier: true,
          onRuntime(value) {
            runtime = value;
            // Record what the handler sends (before the barrier decides the final response).
            const barrierSend = express.response.send;
            express.response.send = function recordedSend(body) {
              if (!this.locals?.beatGalerDurabilityBypass) {
                handlerBodies.push({ path: this.req.path, status: this.statusCode, body: String(body), cookies: this.getHeader('Set-Cookie') });
              }
              return barrierSend.call(this, body);
            };
          },
        });
      },
      requestTimeoutMs: 15_000,
    });
  } finally {
    express.response.send = originalSend;
    restore?.();
  }
});
