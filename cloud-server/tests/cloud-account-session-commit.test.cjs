'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setImmediate, setTimeout } = require('node:timers/promises');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { prepareSessionCutover } = require('./helpers/composition-postgres-bridge.cjs');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

test('Login waits for the session COMMIT and the next request can read the session', async () => {
  const commitStarted = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const pool = createSessionPoolDouble();
  pool.before.sessionCommit = async () => {
    commitStarted.resolve();
    await releaseCommit.promise;
  };
  let loginResponseStarted = false;
  let runtime;

  const express = require('express');
  const originalSend = express.response.send;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const loginBody = { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId };
      const response = send('POST', '/auth/login', { body: loginBody });
      try {
        await Promise.race([commitStarted.promise, response.then(() => assert.fail('Login responded before the session COMMIT started'))]);
        await setImmediate();
        assert.equal(loginResponseStarted, false, 'Login responded while the session COMMIT was pending');
        assert.equal(pool.borrowed, 1, 'Login uses only its own transaction client');
        assert.equal(pool.rows.size, 0);
      } finally {
        releaseCommit.resolve();
        await response;
      }

      const login = await response;
      assert.equal(login.status, 200);
      const { token } = JSON.parse(login.data);
      assert.equal(pool.rows.get(createHash('sha256').update(token).digest('hex')).user_id, account.id);
      const next = await send('POST', '/auth/session', {
        headers: { authorization: `Bearer ${token}` },
        body: { beatgalerUserId: account.beatgalerUserId },
      });
      assert.equal(next.status, 200);
      assert.equal(JSON.parse(next.data).user.id, account.id);

      // E2: `issue` waits for pending legacy writes without holding a client.
      const legacyWrite = Promise.withResolvers();
      void runtime.enqueue('fixture legacy write', () => legacyWrite.promise);
      const waiting = send('POST', '/auth/login', { body: loginBody });
      try {
        await setTimeout(500);
        assert.equal(pool.borrowed, 0, 'Login borrowed a client while a legacy write was pending');
        assert.equal(pool.rows.size, 1, 'Login issued a session before the legacy write finished');
      } finally {
        legacyWrite.resolve();
        await waiting;
      }
      assert.equal((await waiting).status, 200);
      assert.equal(pool.rows.size, 2);
      assert.equal(pool.borrowed, 0);
    }, {
      prepare(stateDir) {
        restore = prepareSessionCutover(stateDir, {
          pool,
          onRuntime(value) {
            runtime = value;
            // Observe the handler's response without the additional global barrier.
            express.response.send = function observedSend(body) {
              if (this.req.path === '/auth/login') loginResponseStarted = true;
              return originalSend.call(this, body);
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
