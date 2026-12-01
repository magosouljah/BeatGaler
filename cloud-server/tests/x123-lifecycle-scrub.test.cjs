'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const accountLifecycle = require('../account-lifecycle');
const { ACCOUNTS_FILE_NAME } = require('../auth-helpers');
const { installLegacyJsonCompatibility } = require('../control-plane-json-compat');
const { d8LifecycleEnv, installImmediateAccountDeletion } = require('../d8-ro-resolutions');
const { createEmailVerificationFakePool } = require('./email-verification-fake-pool.cjs');
const { withCloud } = require('./helpers/composition-cloud.cjs');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort, resolveRequest } = require('./helpers/session-fixtures.cjs');

const sessionToken = 'x123-invented-session-token';
const sessionHash = crypto.createHash('sha256').update(sessionToken).digest('hex');
const newPassword = 'x123-invented-new-password';
const jsonBytes = value => `${JSON.stringify(value, null, 2)}\n`;
const sessionHeaders = { authorization: `Bearer ${sessionToken}` };

async function signedRequest(subject, body) {
  const port = createMemorySessionPort();
  port.rows.set(sessionHash, { session_key_hash: sessionHash, user_id: subject.id, expires_at: new Date(Date.now() + 60_000) });
  return resolveRequest({ method: 'POST', path: '/auth/account', headers: { ...sessionHeaders }, body },
    { dataDir: os.tmpdir(), sessions: createSessionAuthority(port) });
}

async function withState(authority, exercise, { startupTombstone = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x123-scrub-'));
  const authPath = path.join(dir, ACCOUNTS_FILE_NAME);
  const persistentPath = path.join(dir, 'cloud-data.json');
  const statePath = path.join(dir, 'account-lifecycle-state.json');
  const subject = { id: 'x123-subject', email: 'subject@example.test' };
  const survivor = {
    id: 'x123-survivor',
    mfaSecret: 'XINVENTEDMFATEST',
    providers: { google: { accessToken: 'x123-invented-access', refreshToken: 'x123-invented-refresh' } },
  };
  const auth = {
    users: [subject, survivor],
    sessions: { [sessionHash]: { userId: subject.id, expiresAt: Date.now() + 60_000 } },
  };
  const cloud = {
    linkedAccounts: {
      deletedInstall: { beatgalerAccountId: subject.id },
      keptInstall: { beatgalerAccountId: survivor.id, apiHash: 'x123-invented-cloud-api-hash' },
    },
    uploadedFiles: { removed: { beatgalerUserId: 'deletedInstall' } },
    beatTopics: { 'deletedInstall:beat': { topicId: 1 } },
    pendingTopicDeletes: { 'deletedInstall:pending': { topicId: 2 } },
    messageRedirects: { 'deletedInstall:redirect': { messageId: 3 } },
  };
  const original = {
    writeFileSync: fs.writeFileSync,
    renameSync: fs.renameSync,
    readFileSync: fs.readFileSync,
  };
  const writes = [];
  const renames = [];
  const virtualSaves = [];
  const secrets = [
    survivor.mfaSecret, survivor.providers.google.accessToken, survivor.providers.google.refreshToken,
    cloud.linkedAccounts.keptInstall.apiHash, sessionToken, newPassword,
  ];
  let uninstall;
  try {
    if (startupTombstone) fs.writeFileSync(statePath, JSON.stringify({ tombstones: { [subject.id]: {} } }));
    if (authority === 'json') {
      fs.writeFileSync(authPath, JSON.stringify(auth));
      fs.writeFileSync(persistentPath, JSON.stringify(cloud));
    }
    // The bridge captures these wrappers as its original filesystem functions.
    fs.writeFileSync = function recordDiskWrite(file, data, ...args) {
      writes.push({ file, data: Buffer.from(data) });
      return original.writeFileSync.call(this, file, data, ...args);
    };
    fs.renameSync = function recordDiskRename(from, to) {
      renames.push(from, to);
      return original.renameSync.call(this, from, to);
    };
    if (authority === 'postgres') {
      uninstall = installLegacyJsonCompatibility({
        fsModule: fs, authPath, persistentPath, initialAuth: auth, initialPersistent: cloud,
        runtime: {
          saveAuthSnapshot(value) { virtualSaves.push(value); },
        },
      });
    }

    // Both direct fixtures have a pool, including the default JSON runtime.
    const pool = createEmailVerificationFakePool([subject]);
    if (authority === 'postgres') {
      // With PostgreSQL authority, only auth_sessions supplies the hashes to revoke.
      const { query } = pool;
      pool.query = async (sql, params) => {
        const result = await query(sql, params);
        return sql.startsWith('SELECT session_key_hash FROM auth_sessions') ? { rows: [{ session_key_hash: sessionHash }] } : result;
      };
    }
    const revocations = [];
    const getCapabilityStore = () => ({
      async revokeAuthSession(input) { revocations.push(input); },
    });
    const deliveries = [];
    const runtime = accountLifecycle.createAccountLifecycleRuntime({
      dataDir: dir, env: d8LifecycleEnv({}), pool, getCapabilityStore,
      readIdentity: uninstall?.readIdentity,
      emailNotifier: async message => { deliveries.push(message); },
      ...(authority === 'postgres' ? { postgresAuthority: true } : {}),
    });

    assert.equal(runtime.api.state.accountsSnapshot().users[1].mfaSecret, survivor.mfaSecret);
    await exercise({
      runtime, auth, cloud, subject, survivor, pool, revocations, secrets, deliveries,
      readAccounts: () => original.readFileSync(authPath, 'utf8'),
      readCloud: () => original.readFileSync(persistentPath, 'utf8'),
    });

    const files = fs.readdirSync(dir);
    assert.ok(writes.some(({ file }) => String(file).startsWith(statePath)), 'lifecycle state must still be written');
    assert.ok(files.includes(path.basename(statePath)), 'lifecycle state must still reach its final path');
    if (authority === 'postgres') {
      const controlPlaneFile = file => /^(accounts-data|cloud-data)/.test(path.basename(file));
      assert.deepEqual(writes.filter(({ file }) => controlPlaneFile(file)).map(({ file }) => path.basename(file)), [],
        'control-plane writes reached the original filesystem');
      assert.deepEqual(renames.filter(controlPlaneFile), [], 'control-plane renames reached the original filesystem');
      assert.deepEqual(files.filter(controlPlaneFile), [], 'control-plane files remained on disk');
      for (const { file, data } of [
        ...writes,
        ...files.map(name => ({ file: name, data: original.readFileSync(path.join(dir, name)) })),
      ]) {
        assert.ok(secrets.every(secret => !data.includes(secret)), `invented secret written to ${path.basename(file)}`);
      }
      assert.equal(virtualSaves.length, 0, 'scrubs must not save through the virtual JSON bridge');
    }
  } finally {
    uninstall?.();
    fs.writeFileSync = original.writeFileSync;
    fs.renameSync = original.renameSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function assertFilteredDeletion({ survivor, cloud, readAccounts, readCloud }) {
  assert.equal(readAccounts(), jsonBytes({ users: [survivor], sessions: {} }));
  assert.equal(readCloud(), jsonBytes({
    linkedAccounts: { keptInstall: cloud.linkedAccounts.keptInstall },
    uploadedFiles: {}, beatTopics: {}, pendingTopicDeletes: {}, messageRedirects: {},
  }));
}

for (const authority of ['postgres', 'json']) {
  test(`${authority}: D8 startup scrub`, () => withState(authority, fixture => {
    const { runtime, subject } = fixture;
    installImmediateAccountDeletion(runtime);
    assert.deepEqual(runtime.api.state.stateSnapshot().tombstones, {});
    assert.ok(runtime.api.state.deletedUserIds.has(subject.id));
    if (authority === 'json') assertFilteredDeletion(fixture);
  }, { startupTombstone: true }));

  test(`${authority}: D8 account deletion`, () => withState(authority, async fixture => {
    const { runtime, subject, revocations, secrets } = fixture;
    installImmediateAccountDeletion(runtime);
    const exportToken = runtime.api.session.issueReauth(subject.id, sessionHash, 'password');
    secrets.push(exportToken);
    const exported = response();
    await runtime.api.data.exportAccount(await signedRequest(subject, { reauthToken: exportToken }), exported);
    assert.equal(exported.statusCode, 200);
    assert.deepEqual(exported.body.export.linked_installations, [
      { installation_id: 'deletedInstall', storage_chat_id: null, storage_chat_title: null },
    ]);
    const reauthToken = runtime.api.session.issueReauth(subject.id, sessionHash, 'password');
    secrets.push(reauthToken);
    const res = response();
    await runtime.api.data.deleteAccount(await signedRequest(subject, { reauthToken }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.deleted, true);
    assert.ok(runtime.api.state.deletedUserIds.has(subject.id));
    assert.deepEqual(revocations, [{ authSessionHash: sessionHash, reason: 'account_delete' }]);
    if (authority === 'json') assertFilteredDeletion(fixture);
  }));

  test(`${authority}: password reset`, () => withState(authority, async fixture => {
    const { runtime, subject, survivor, revocations, readAccounts, secrets, deliveries } = fixture;
    const request = response();
    await runtime.api.password.requestPasswordReset({ body: { email: subject.email } }, request);
    assert.equal(request.statusCode, 202);
    assert.equal(deliveries.length, 1);
    const [{ kind, to, token }] = deliveries;
    assert.equal(kind, 'password_reset');
    assert.equal(to, subject.email);
    secrets.push(token);
    const res = response();
    await runtime.api.password.completePasswordReset({ body: { token, newPassword } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { ok: true, sessions_revoked: true });
    assert.deepEqual(revocations, [{ authSessionHash: sessionHash, reason: 'password_reset' }]);
    const { passwordHash, passwordSalt } = runtime.passwordOverrideForUser(subject.id);
    assert.ok(passwordHash && passwordSalt);
    if (authority === 'json') {
      assert.equal(readAccounts(), jsonBytes({ users: [{ ...subject, passwordHash, passwordSalt }, survivor], sessions: {} }));
    }
  }));

  test(`${authority}: revokeUserSessions for email change`, () => withState(authority, async fixture => {
    const { runtime, subject, auth, pool, revocations, readAccounts } = fixture;
    const req = await signedRequest(subject, {});
    assert.equal(runtime.api.session.sessionInfoFromRequest(req)?.userId, subject.id);
    assert.equal(await runtime.api.session.revokeUserSessions(subject.id, 'email_change'), 1);
    assert.deepEqual(revocations, [{ authSessionHash: sessionHash, reason: 'email_change' }]);
    assert.ok(runtime.api.state.stateSnapshot().revoked_session_hashes.includes(sessionHash));
    assert.equal(runtime.api.session.sessionInfoFromRequest(req), null);
    assert.ok(pool.statements.some(({ text }) => text === 'DELETE FROM auth_sessions WHERE user_id=$1'));
    if (authority === 'json') assert.equal(readAccounts(), jsonBytes({ ...auth, sessions: {} }));
  }));
}

test('postgres bridge fails closed when a caller omits the authority option', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x123-bridge-'));
  const originalWrite = fs.writeFileSync;
  const writes = [];
  const savedAuth = [];
  const secret = 'x123-invented-omitted-option-secret';
  const authPath = path.join(dir, ACCOUNTS_FILE_NAME);
  const persistentPath = path.join(dir, 'cloud-data.json');
  let uninstall;
  try {
    fs.writeFileSync = function recordDiskWrite(file, ...args) {
      writes.push(path.basename(String(file)));
      return originalWrite.call(this, file, ...args);
    };
    uninstall = installLegacyJsonCompatibility({
      fsModule: fs, authPath, persistentPath,
      initialAuth: { users: [{ id: 'survivor', mfaSecret: secret }], sessions: {} },
      initialPersistent: { linkedAccounts: { kept: { apiHash: secret } } },
      runtime: { saveAuthSnapshot(value) { savedAuth.push(value); } },
    });
    const runtime = accountLifecycle.createAccountLifecycleRuntime({ dataDir: dir, env: {} });
    const rejected = { code: 'CONTROL_PLANE_PHYSICAL_WRITE_BLOCKED' };
    assert.throws(() => runtime.api.state.scrubAccountsFile(), rejected);
    assert.throws(() => runtime.api.state.scrubCloudFile(), rejected);
    for (const target of [authPath, persistentPath]) {
      for (const suffix of ['.tmp-1-ab', '.ro-d8-1-ab', '.bak']) {
        assert.throws(() => fs.writeFileSync(`${target}${suffix}`, secret), rejected);
      }
    }
    fs.writeFileSync(`${authPath}.tmp`, '{"fixture":true}');
    fs.renameSync(`${authPath}.tmp`, authPath);
    assert.deepEqual(JSON.parse(fs.readFileSync(authPath, 'utf8')), { fixture: true });
    // E3: las cuentas conservan su escritura virtual; el estado persistente ya no tiene ninguna.
    for (const target of [persistentPath, `${persistentPath}.tmp`]) assert.throws(() => fs.writeFileSync(target, '{}'), rejected);
    assert.deepEqual(JSON.parse(fs.readFileSync(persistentPath, 'utf8')), { linkedAccounts: { kept: { apiHash: secret } } });
    assert.deepEqual(savedAuth, [{ fixture: true }]);
    assert.deepEqual(writes, [], 'nothing may reach the original filesystem');
    assert.deepEqual(fs.readdirSync(dir), []);
    const other = path.join(dir, 'account-lifecycle-state.json');
    fs.writeFileSync(`${other}.tmp-1-ab`, '{}');
    assert.deepEqual(writes, ['account-lifecycle-state.json.tmp-1-ab'], 'unrelated state files stay writable');
  } finally {
    uninstall?.();
    fs.writeFileSync = originalWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.js passes postgresAuthority=false when JSON is the authority', async () => {
  const original = accountLifecycle.installAccountLifecycle;
  const observed = [];
  try {
    await withCloud(() => {
      assert.deepEqual(observed, [false]);
    }, {
      inMemory: true,
      prepare() {
        accountLifecycle.installAccountLifecycle = (ctx, options) => {
          observed.push(options.postgresAuthority);
          return original(ctx, options);
        };
      },
    });
  } finally {
    accountLifecycle.installAccountLifecycle = original;
  }
});
