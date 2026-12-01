'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { preparePostgresBridgeForJsonCloud, takeVaults } = require('./helpers/composition-postgres-bridge.cjs');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');
const { decryptSecretFromStorage, encryptSecretForStorage } = require('../secret-envelope');

const key = Buffer.alloc(32, 7);
const keyVersion = 3;
const browser = { 'x-beatgaler-client': 'web', origin: 'http://127.0.0.1' };

async function startOAuth(send, provider, headers = browser) {
  let reauthToken;
  if (headers.authorization) {
    const reauth = await send('POST', '/auth/reauth', { headers, body: { password: account.password } });
    assert.equal(reauth.status, 200, reauth.data);
    reauthToken = JSON.parse(reauth.data).reauth_token;
  }
  const start = await send('POST', '/auth/oauth/start', {
    headers,
    body: { provider, beatgalerUserId: account.beatgalerUserId, reauthToken },
  });
  assert.equal(start.status, 200, start.data);
  const state = new URL(JSON.parse(start.data).authorization_url).searchParams.get('state');
  return '/auth/oauth/' + provider + '/callback?' + new URLSearchParams({ state, code: 'test-code' });
}

test('OAuth callback waits for the provider COMMIT, encrypts Google and clears X token columns', async () => {
  const commitStarted = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const legacyX = encryptSecretForStorage('old-x-token', { key, keyVersion, aad: 'provider:x:' + account.id + ':access' });
  const durable = new Map([['x', [legacyX.ciphertext, legacyX.nonce, null, null, keyVersion, new Date(60_000)]]]);
  const pool = {
    async query() { return { rows: [], rowCount: 1 }; },
    async connect() {
      const written = new Map();
      return {
        async query(sql, params) {
          if (sql.startsWith('INSERT INTO provider_identities')) {
            written.set(params[2], params.slice(5));
          }
          if (sql === 'COMMIT') {
            if (written.has('google')) {
              commitStarted.resolve();
              await releaseCommit.promise;
            }
            for (const [provider, columns] of written) durable.set(provider, columns);
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  };
  const express = require('express');
  const originalSend = express.response.send;
  const originalFetch = globalThis.fetch;
  let googleResponseStarted = false;
  let restore;
  try {
    await withCloud(async (_app, send) => {
      assert.equal(durable.get('x')[0], legacyX.ciphertext);
      const login = await send('POST', '/auth/login', {
        body: { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId },
      });
      assert.equal(login.status, 200, login.data);
      assert.equal(durable.get('x')[0], legacyX.ciphertext, 'a PostgreSQL sign-in writes no accounts');
      const headers = { ...browser, authorization: 'Bearer ' + JSON.parse(login.data).token };
      const googlePath = await startOAuth(send, 'google', headers);
      const response = send('GET', googlePath, { headers: browser });
      try {
        await Promise.race([commitStarted.promise, response.then(result => {
          assert.equal(result.status, 200, result.data);
          assert.fail('Google responded before the provider COMMIT started');
        })]);
        await setImmediate();
        assert.equal(googleResponseStarted, false, 'Google responded while the provider COMMIT was pending');
        assert.equal(durable.has('google'), false);
      } finally {
        releaseCommit.resolve();
        await response;
      }
      const callback = await response;
      assert.equal(callback.status, 200, callback.data);
      assert.deepEqual(durable.get('x'), Array(6).fill(null), 'the legacy X token and expiry were erased at that COMMIT');
      const [access, accessNonce, refresh, refreshNonce, version, expires] = durable.get('google');
      assert.equal(version, keyVersion);
      assert.ok(expires instanceof Date && expires.getTime() > Date.now());
      for (const [kind, ciphertext, nonce] of [['access', access, accessNonce], ['refresh', refresh, refreshNonce]]) {
        const aad = ['provider:google', account.id, kind].join(':');
        assert.equal(decryptSecretFromStorage({ ciphertext, nonce, keyVersion: version }, {
          aad, resolveKey: v => v === keyVersion ? key : undefined,
        }), 'google-' + kind);
      }
      const xPath = await startOAuth(send, 'x');
      const xResponse = await send('GET', xPath, { headers: browser });
      assert.equal(xResponse.status, 200, xResponse.data);
      assert.deepEqual(durable.get('x'), Array(6).fill(null), 'the X exchange did not persist its tokens or expiry');
    }, {
      prepare(stateDir) {
        process.env.GOOGLE_CLIENT_ID = 'test-google-client';
        process.env.GOOGLE_CLIENT_SECRET = 'test-google-secret';
        process.env.X_CLIENT_ID = 'test-x-client';
        process.env.BEATGALER_OAUTH_PUBLIC_BASE = 'http://127.0.0.1';
        const responses = new Map([
          ['https://oauth2.googleapis.com/token', { access_token: 'google-access', refresh_token: 'google-refresh' }],
          ['https://openidconnect.googleapis.com/v1/userinfo', { sub: 'google-subject', email: 'google@example.test', email_verified: true }],
          ['https://api.x.com/2/oauth2/token', { access_token: 'new-x-access', refresh_token: 'new-x-refresh' }],
          ['https://api.x.com/2/users/me?user.fields=name,username,profile_image_url', { data: { id: 'x-subject', username: account.username } }],
        ]);
        globalThis.fetch = async url => {
          assert.ok(responses.has(String(url)), 'unexpected fetch ' + String(url));
          return Response.json(responses.get(String(url)));
        };
        const cutover = require('../control-plane-cutover-runtime');
        const prepareCutover = cutover.prepareControlPlaneCutover;
        const { createPostgresProviderWriter } = require('../identity-store');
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
          const sessions = createMemorySessionPort();
          const initialAuth = takeVaults(JSON.parse(fs.readFileSync(authPath, 'utf8')), sessions.vaultRows);
          const runtime = new PostgresControlPlaneRuntime({ pool, cryptoConfig: { key, keyVersion } });
          await installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth });
          const prepareProviderWrite = createPostgresProviderWriter(runtime.cryptoConfig, initialAuth);
          uninstall = bridge.install({
            fsModule: fs, runtime, authPath, initialAuth, initialPersistent: {},
            persistentPath: path.join(stateDir, 'cloud-data.json'),
            saveIdentitySnapshot: snapshot => runtime.saveAuthSnapshot(snapshot, prepareProviderWrite(snapshot)),
          });
          // Observe the handler without the global HTTP barrier.
          express.response.send = function observedSend(body) {
            if (this.req.path === '/auth/oauth/google/callback') googleResponseStarted = true;
            return originalSend.call(this, body);
          };
          return {
            ...config, readIdentity: uninstall.readIdentity, identitySessions: sessions,
            writeIdentityProviders: uninstall.commitAuth,
          };
        };
      },
      restoreState(stateDir) {
        const file = path.join(stateDir, 'accounts-data.json');
        const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
        fixture.users[0].providers = {
          x: { id: 'x-subject', username: account.username, accessToken: 'old-x-token', tokenExpiresAt: 60_000 },
        };
        fs.writeFileSync(file, JSON.stringify(fixture));
      },
      requestTimeoutMs: 15_000,
    });
  } finally {
    express.response.send = originalSend;
    globalThis.fetch = originalFetch;
    restore?.();
  }
});
