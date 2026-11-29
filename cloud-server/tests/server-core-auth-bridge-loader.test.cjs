'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { findLocalSecretFiles } = require('./helpers/local-secret-files.cjs');
const { attempts } = require('./helpers/catalog-net-guard.cjs');
require('./helpers/no-dotenv.cjs');

// This filename is also invoked by the auth-hardening package script.
test('a JSON save retains both stable ids when usernames normalize to the same key', () => {
  assert.equal(findLocalSecretFiles(path.resolve(__dirname, '../..')).length, 0, 'requires a clean Cloud checkout');
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-core-auth-json-'));
  const originalEnv = process.env;
  try {
    process.env = {
      NODE_ENV: 'test',
      BEATGALER_CONTROL_PLANE_AUTHORITY: 'json',
      BEATGALER_POSTGRES_ENABLED: 'false',
      BEATGALER_STATE_DIR: stateDir,
      DIRECT_DIAGNOSTICS_DIR: process.env.DIRECT_DIAGNOSTICS_DIR || stateDir,
      TRANSPORT_BOTS_FILE: path.join(stateDir, 'no-pool.json'),
      TRANSPORT_POOL_STATE: path.join(stateDir, 'pool-state.json'),
      MASTERS_FILE: path.join(stateDir, 'no-masters.json'),
      VAULT_REGISTRY_FILE: path.join(stateDir, 'vaults.json'),
      AWS_EC2_METADATA_DISABLED: 'true',
    };

    const file = path.join(stateDir, 'accounts-data.json');
    fs.writeFileSync(file, JSON.stringify({
      users: [
        { id: 'usr_first', username: '@shared', email: 'first@example.test' },
        { id: 'usr_second', username: 'shared', email: 'second@example.test' },
      ],
      sessions: {},
    }));

    // Load the JSON core directly so the outer stable-id filter cannot repair a bad save.
    const { __beatgalerAuthBridge: bridge } = require('../server-core');
    assert.equal(bridge.userIdByUsername('shared'), 'usr_second');
    bridge.createSession('usr_first');

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(saved.users.map(({ id, username }) => ({ id, username })), [
      { id: 'usr_first', username: 'shared' },
      { id: 'usr_second', username: 'shared' },
    ]);
    assert.deepEqual(Object.values(saved.sessions).map(session => session.userId), ['usr_first']);
    assert.deepEqual(attempts, []);
  } finally {
    process.env = originalEnv;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
