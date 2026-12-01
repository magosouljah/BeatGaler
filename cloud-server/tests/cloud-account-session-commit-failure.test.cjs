'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud } = require('./helpers/composition-postgres-bridge.cjs');

// M7.5n-n4a-r (R3): si el COMMIT de la sesión falla, ningún camino entrega el token. El manejador ya no lo recibe
// (se observa su respuesta antes de la barrera) y la respuesta final es la de X80: 503 sin cookies.
test('Login whose session COMMIT fails never builds a response with the token nor a session cookie', async () => {
  const pool = {
    async query() { return { rows: [], rowCount: 1 }; },
    async connect() {
      let inserted = false;
      return {
        async query(sql) {
          if (sql.startsWith('INSERT INTO auth_sessions')) inserted = true;
          if (sql === 'COMMIT' && inserted) throw new Error('fake COMMIT failure');
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  };
  const handlerBodies = [];
  const express = require('express');
  const originalSend = express.response.send;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      const login = await send('POST', '/auth/login', {
        body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      assert.equal(login.status, 503);
      assert.deepEqual(JSON.parse(login.data), { error: 'Control-plane persistence unavailable. Request was not acknowledged.' });
      assert.equal(login.headers['set-cookie'], undefined);
      const handlerBody = handlerBodies.find(item => item.path === '/auth/login');
      assert.ok(handlerBody, 'the login handler responded');
      assert.equal(handlerBody.status, 503);
      const parsed = JSON.parse(handlerBody.body);
      assert.equal(parsed.token, undefined, 'the login handler built a response with the uncommitted token');
      assert.doesNotMatch(handlerBody.body, /"token"|beatgaler_session/);
      assert.equal(handlerBody.cookies, undefined, 'the login handler set cookies for the uncommitted session');
    }, {
      prepare(stateDir) {
        const cutover = require('../control-plane-cutover-runtime');
        const prepareCutover = cutover.prepareControlPlaneCutover;
        const { installExpressDurabilityBarrier } = require('../control-plane-json-compat');
        const { createPostgresSessionWriter } = require('../identity-store');
        const { installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
        const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
        const bridge = preparePostgresBridgeForJsonCloud();
        let uninstall;
        let uninstallBarrier;
        restore = () => {
          bridge.restore();
          cutover.prepareControlPlaneCutover = prepareCutover;
          uninstallBarrier?.();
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
          uninstallBarrier = installExpressDurabilityBarrier(express, runtime, { logger: { error() {} } });
          // Record what the handler sends (before the barrier decides the final response).
          const barrierSend = express.response.send;
          express.response.send = function recordedSend(body) {
            if (!this.locals?.beatGalerDurabilityBypass) {
              handlerBodies.push({ path: this.req.path, status: this.statusCode, body: String(body), cookies: this.getHeader('Set-Cookie') });
            }
            return barrierSend.call(this, body);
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
