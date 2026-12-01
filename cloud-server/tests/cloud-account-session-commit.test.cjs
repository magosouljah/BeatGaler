'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud } = require('./helpers/composition-postgres-bridge.cjs');

test('Login waits for the session COMMIT and the next request can read the session', async () => {
  const commitStarted = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const durable = new Map();
  let loginResponseStarted = false;
  const pool = {
    async query() { return { rows: [], rowCount: 1 }; },
    async connect() {
      let inserted;
      return {
        async query(sql, params) {
          if (sql.startsWith('INSERT INTO auth_sessions')) inserted = params;
          if (sql === 'COMMIT' && inserted) {
            commitStarted.resolve();
            await releaseCommit.promise;
            durable.set(inserted[0], inserted[1]);
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  };

  const express = require('express');
  const originalSend = express.response.send;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const response = send('POST', '/auth/login', {
        body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      try {
        await Promise.race([commitStarted.promise, response.then(() => assert.fail('Login responded before the session COMMIT started'))]);
        await setImmediate();
        assert.equal(loginResponseStarted, false, 'Login responded while the session COMMIT was pending');
        assert.equal(durable.size, 0);
      } finally {
        releaseCommit.resolve();
        await response;
      }

      const login = await response;
      assert.equal(login.status, 200);
      const { token } = JSON.parse(login.data);
      assert.equal(durable.get(createHash('sha256').update(token).digest('hex')), account.id);
      const next = await send('POST', '/auth/session', {
        headers: { authorization: `Bearer ${token}` },
        body: { beatgalerUserId: account.beatgalerUserId },
      });
      assert.equal(next.status, 200);
      assert.equal(JSON.parse(next.data).user.id, account.id);
    }, {
      prepare(stateDir) {
        const cutover = require('../control-plane-cutover-runtime');
        const prepareCutover = cutover.prepareControlPlaneCutover;
        const { createPostgresSessionWriter } = require('../identity-store');
        const { installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
        const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
        const bridge = preparePostgresBridgeForJsonCloud();
        let uninstall;
        restore = () => {
          bridge.restore();
          cutover.prepareControlPlaneCutover = prepareCutover;
          uninstall?.();
        };
        cutover.prepareControlPlaneCutover = async options => {
          const config = await prepareCutover(options);
          const authPath = path.join(stateDir, 'accounts-data.json');
          const initialAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
          const runtime = new PostgresControlPlaneRuntime({ pool, cryptoConfig: { key: Buffer.alloc(32, 7), keyVersion: 1 } });
          await installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth });
          uninstall = bridge.install({
            fsModule: fs, runtime, authPath, persistentPath: path.join(stateDir, 'cloud-data.json'),
            initialAuth, initialPersistent: {},
            saveIdentitySnapshot: createPostgresSessionWriter(runtime, initialAuth),
          });
          // Observe the handler's response without the additional global barrier.
          express.response.send = function observedSend(body) {
            if (this.req.path === '/auth/login') loginResponseStarted = true;
            return originalSend.call(this, body);
          };
          return { ...config, readIdentity: uninstall.readIdentity, writeIdentitySession: uninstall.commitAuth };
        };
      },
      requestTimeoutMs: 15_000,
    });
  } finally {
    express.response.send = originalSend;
    restore?.();
  }
});
