'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud } = require('./helpers/composition-postgres-bridge.cjs');

test('login espera el COMMIT del vault y MASTER espera fuera de SQL', async () => {
  const masterStarted = Promise.withResolvers();
  const releaseMaster = Promise.withResolvers();
  const vaultCommitStarted = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const activeTransactions = new Set();
  const chatId = '-1001234567890';
  let masterCalls = 0;
  let durableChat;
  let restore;
  const pool = {
    async query() { return { rows: [], rowCount: 1 }; },
    async connect() {
      let pendingChat;
      const client = {
        async query(sql, params) {
          if (sql === 'BEGIN') activeTransactions.add(client);
          if (sql.startsWith('INSERT INTO vaults')) pendingChat = params[2];
          if (sql === 'COMMIT') {
            if (pendingChat) {
              vaultCommitStarted.resolve();
              await releaseCommit.promise;
              durableChat = pendingChat;
            }
            activeTransactions.delete(client);
          }
          if (sql === 'ROLLBACK') activeTransactions.delete(client);
          return { rows: [], rowCount: 0 };
        },
        release() { assert.ok(!activeTransactions.has(client)); },
      };
      return client;
    },
  };
  const express = require('express');
  const originalSend = express.response.send;
  let responsesStarted = 0;
  try {
    await withCloud(async (_app, send) => {
      const login = () => send('POST', '/auth/login', {
        body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      const first = login();
      try {
        await Promise.race([masterStarted.promise, first.then(result => assert.fail('MASTER was skipped: ' + result.data))]);
        await setImmediate();
        assert.equal(activeTransactions.size, 0, 'MASTER is pending with a SQL transaction open');
        assert.equal(responsesStarted, 0);
        releaseMaster.resolve();
        await Promise.race([vaultCommitStarted.promise, first.then(result => assert.fail('Vault COMMIT was skipped: ' + result.data))]);
        await setImmediate();
        assert.equal(responsesStarted, 0, 'Login responded while the vault COMMIT was pending');
        assert.equal(durableChat, undefined);
      } finally {
        releaseMaster.resolve();
        releaseCommit.resolve();
      }
      const response = await first;
      assert.equal(response.status, 200, response.data);
      assert.equal(JSON.parse(response.data).user.storage_ready, true);
      assert.equal(masterCalls, 1);
      assert.equal(durableChat, chatId);
    }, {
      prepare(stateDir) {
        const cutover = require('../control-plane-cutover-runtime');
        const prepareCutover = cutover.prepareControlPlaneCutover;
        const { createPostgresSessionWriter } = require('../identity-store');
        const { flushIdentityVaults } = require('../identity-vault-writer');
        const { installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
        const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
        const master = require('../master-storage');
        const bridge = preparePostgresBridgeForJsonCloud();
        let uninstall;
        restore = () => {
          bridge.restore();
          cutover.prepareControlPlaneCutover = prepareCutover;
          uninstall?.();
        };
        cutover.prepareControlPlaneCutover = async options => {
          const config = await prepareCutover(options);
          master.masterStorageReady = () => true;
          master.createPrivateUserStorageGroup = async ({ accountId }) => {
            assert.equal(accountId, account.id);
            masterCalls += 1;
            masterStarted.resolve();
            await releaseMaster.promise;
            assert.equal(activeTransactions.size, 0, 'MASTER finished with a SQL transaction open');
            return { botApiChatId: chatId, title: 'Vault de prueba' };
          };
          const authPath = path.join(stateDir, 'accounts-data.json');
          const initialAuth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
          const runtime = new PostgresControlPlaneRuntime({ pool, cryptoConfig: { key: Buffer.alloc(32, 7), keyVersion: 1 } });
          await installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth, flushVaults: flushIdentityVaults });
          uninstall = bridge.install({
            fsModule: fs, runtime, authPath, initialAuth, initialPersistent: {},
            persistentPath: path.join(stateDir, 'cloud-data.json'),
            saveIdentitySnapshot: createPostgresSessionWriter(runtime, initialAuth),
          });
          // La barrera global y la sesión durable podrían ocultar un await ausente en ensureUserStorage.
          express.response.send = function observedSend(body) {
            if (this.req.path === '/auth/login') responsesStarted += 1;
            return originalSend.call(this, body);
          };
          return { ...config, readIdentity: uninstall.readIdentity, writeIdentityVault: uninstall.commitAuth };
        };
      },
      restoreState(stateDir) {
        const file = path.join(stateDir, 'accounts-data.json');
        const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
        snapshot.users[0].storageChatId = null;
        fs.writeFileSync(file, JSON.stringify(snapshot));
      },
      requestTimeoutMs: 15_000,
    });
  } finally {
    express.response.send = originalSend;
    restore?.();
  }
});

