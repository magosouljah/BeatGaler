'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud } = require('./helpers/composition-postgres-bridge.cjs');
const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
const { createPostgresInstallationWriter } = require('../identity-installation-writer');

test('POST /auth/session espera el COMMIT de la instalación antes de responder', async () => {
  const installationId = 'new-installation';
  const commitStarted = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  let durable;
  let released = 0;
  const pool = {
    async connect() {
      let pending;
      let alreadyReleased = false;
      return {
        async query(sql, params) {
          if (sql.startsWith('SELECT payload')) return { rows: durable ? [{ payload: durable }] : [] };
          if (sql.startsWith('INSERT INTO runtime_compat_state') || sql.startsWith('UPDATE runtime_compat_state')) {
            pending = JSON.parse(params[1]);
            return { rowCount: 1 };
          }
          if (sql === 'COMMIT') {
            if (pending.linkedAccounts[installationId]) {
              commitStarted.resolve();
              await releaseCommit.promise;
            }
            durable = pending;
          }
          return { rowCount: 0 };
        },
        release() {
          assert.equal(alreadyReleased, false);
          alreadyReleased = true;
          released += 1;
        },
      };
    },
  };
  const express = require('express');
  const originalSend = express.response.send;
  let sessionResponseStarted = false;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const login = await send('POST', '/auth/login', {
        body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      assert.equal(login.status, 200, login.data);
      const { token } = JSON.parse(login.data);
      const response = send('POST', '/auth/session', {
        headers: { authorization: `Bearer ${token}` }, body: { beatgalerUserId: installationId },
      });
      try {
        await Promise.race([commitStarted.promise, response.then(() => assert.fail('La reanudación respondió sin iniciar COMMIT'))]);
        await setImmediate();
        assert.equal(sessionResponseStarted, false, 'La reanudación respondió con el COMMIT de instalación pendiente');
        assert.equal(durable.linkedAccounts[installationId], undefined);
        assert.equal(released, 1);
      } finally {
        releaseCommit.resolve();
        await response;
      }
      const resumed = await response;
      assert.equal(resumed.status, 200, resumed.data);
      assert.equal(durable.linkedAccounts[installationId].beatgalerAccountId, account.id);
      assert.equal(released, 2);
    }, {
      prepare(stateDir) {
        const cutover = require('../control-plane-cutover-runtime');
        const prepareCutover = cutover.prepareControlPlaneCutover;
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
          const runtime = new PostgresControlPlaneRuntime({ pool });
          runtime.saveAuthSnapshot = async () => {};
          uninstall = bridge.install({
            fsModule: fs, runtime, authPath, initialAuth, initialPersistent: {},
            persistentPath: path.join(stateDir, 'cloud-data.json'),
            saveInstallations: createPostgresInstallationWriter(runtime),
          });
          // Observe the handler's response without the global durability barrier.
          express.response.send = function observedSend(body) {
            if (this.req.body?.beatgalerUserId === installationId) sessionResponseStarted = true;
            return originalSend.call(this, body);
          };
          return { ...config, readIdentity: uninstall.readIdentity, writeIdentityInstallations: uninstall.commitInstallations };
        };
      },
      requestTimeoutMs: 15_000,
    });
  } finally {
    express.response.send = originalSend;
    restore?.();
  }
});
