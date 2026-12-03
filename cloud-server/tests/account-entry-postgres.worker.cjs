'use strict';

const express = require('express');
const { Pool } = require('pg');
const { createAccountEntryRoutes } = require('../account-entry-routes');
const { createIdentityTransactions } = require('../identity-transaction');
const { createPostgresAccounts } = require('../identity-accounts');
const { createSessionAuthority } = require('../session-authority');
const { createSessionSecurityRuntime } = require('../session-security');
const { createDurableAuthAbuseControls } = require('../auth-durable-abuse-controls');
const { createAuthAbuseControls } = require('../auth-abuse-controls');

process.once('message', ({ url, key }) => {
  const pool = new Pool({ connectionString: url, ssl: false, max: 2, connectionTimeoutMillis: 3000 });
  const { accounts, sessions: port } = createPostgresAccounts({
    pool, transactions: createIdentityTransactions({ pool }), signupPepper: 'test-only-signup-pepper',
    keyring: { key: Buffer.from(key, 'base64'), keyVersion: 1 },
  });
  const sessions = createSessionAuthority(port, { accounts });
  const security = createSessionSecurityRuntime({ sessions });
  const app = express();
  app.use(createAccountEntryRoutes({
    sessions, security, durable: createDurableAuthAbuseControls({ pool, env: {} }),
    memory: createAuthAbuseControls({ env: {} }), resolveUserPlan: async () => 'test',
    deliveryConfigured: false,
  }));
  const server = app.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
  process.once('disconnect', () => {
    server.closeAllConnections();
    server.close();
    void pool.end();
  });
});
