'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const passwordKdf = require('../password-kdf');
const { createAccountLifecycleRuntime, RECOVERY_PREFIX } = require('../account-lifecycle');
const { installLifecyclePasswordAuthority } = require('../account-lifecycle-password-authority');
const { createSessionAuthority } = require('../session-authority');
const { createJsonSessionPort } = require('../identity-sessions-json');
const { createEmailVerificationFakePool } = require('./email-verification-fake-pool.cjs');
const { resolveRequest } = require('./helpers/session-fixtures.cjs');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: new Map(),
    status(code) { this.statusCode = code; return this; },
    setHeader(name, value) { this.headers.set(String(name).toLowerCase(), value); return this; },
    getHeader(name) { return this.headers.get(String(name).toLowerCase()); },
    json(value) { this.body = value; return this; },
  };
}

function req({ token = '', body = {}, pathName = '/auth/account' } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return { method: 'POST', path: pathName, url: pathName, headers, body };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function makeSharedRevocationPool(sessions, capabilities) {
  return {
    async query(sql, [userId, reason]) {
      if (sql === 'SELECT session_key_hash FROM auth_sessions WHERE user_id=$1') {
        const rows = [...sessions]
          .filter(([, owner]) => owner === userId)
          .map(([hash]) => ({ session_key_hash: hash }));
        return { rows };
      }
      if (sql === "UPDATE direct_capabilities SET status='REVOKED',revoked_at=now(),revoke_reason=$2 WHERE user_id=$1 AND status IN ('ACTIVE','AUTHORIZED')") {
        for (const capability of capabilities) {
          if (capability.userId === userId && ['ACTIVE', 'AUTHORIZED'].includes(capability.status)) {
            capability.status = 'REVOKED';
            capability.reason = reason;
          }
        }
        return { rows: [] };
      }
      if (sql === 'DELETE FROM auth_sessions WHERE user_id=$1') {
        for (const [hash, owner] of sessions) {
          if (owner === userId) sessions.delete(hash);
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected shared revocation query: ${sql}`);
    },
  };
}

async function testSharedRevocation(clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-account-lifecycle-shared-'));
  const userId = 'usr_shared';
  const otherUserId = 'usr_other';
  const localHash = sha256('local-session');
  const durableOnlyHash = sha256('other-process-session');
  const otherUserHash = sha256('other-user-session');
  const localSessions = {
    [localHash]: { userId, createdAt: clock, expiresAt: clock + 60_000 },
    [otherUserHash]: { userId: otherUserId, createdAt: clock, expiresAt: clock + 60_000 },
  };
  const durableSessions = new Map([[localHash, userId], [durableOnlyHash, userId], [otherUserHash, otherUserId]]);
  const capabilities = [
    { userId, status: 'ACTIVE' },
    { userId, status: 'AUTHORIZED' },
    { userId, status: 'REVOKED', reason: 'previous' },
    { userId: otherUserId, status: 'ACTIVE' },
  ];
  const revoked = [];
  const file = path.join(dir, 'accounts-data.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ users: [{ id: userId }, { id: otherUserId }], sessions: localSessions }));
    const runtime = createAccountLifecycleRuntime({
      dataDir: dir,
      now: () => clock,
      env: {},
      pool: makeSharedRevocationPool(durableSessions, capabilities),
      getCapabilityStore: () => ({ async revokeAuthSession(input) { revoked.push(input); } }),
    });

    assert.equal(await runtime.api.session.revokeUserSessions(userId, 'password_reset'), 2);
    assert.deepEqual(revoked.map(input => input.authSessionHash).sort(), [localHash, durableOnlyHash].sort());
    assert.deepEqual(revoked.map(input => input.reason), ['password_reset', 'password_reset']);
    assert.deepEqual([...durableSessions], [[otherUserHash, otherUserId]]);
    assert.deepEqual(readJson(file).sessions, { [otherUserHash]: localSessions[otherUserHash] });
    assert.deepEqual(capabilities, [
      { userId, status: 'REVOKED', reason: 'password_reset' },
      { userId, status: 'REVOKED', reason: 'password_reset' },
      { userId, status: 'REVOKED', reason: 'previous' },
      { userId: otherUserId, status: 'ACTIVE' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-account-lifecycle-'));
  let clock = 1_800_000_000_000;
  const userId = 'usr_lifecycle';
  const salt = '00112233445566778899aabbccddeeff';
  const passwordHash = await passwordKdf.hashPassword('old-password', salt);
  const sessionOne = 'session-one';
  const sessionTwo = 'session-two';
  const sessionHashOne = sha256(sessionOne);
  const sessionHashTwo = sha256(sessionTwo);
  const user = {
    id: userId,
    username: 'life#0001',
    email: 'life@example.com',
    passwordSalt: salt,
    passwordHash,
    createdAt: clock - 50000,
    mfaSecret: 'JBSWY3DPEHPK3PXP',
    providers: {
      google: {
        id: 'google-subject',
        email: 'life@example.com',
        name: 'Life',
        accessToken: 'must-not-export',
        refreshToken: 'must-not-export-either',
      },
    },
  };
  const emailPool = createEmailVerificationFakePool([{ id: userId, email: user.email }]);
  fs.writeFileSync(path.join(dir, 'accounts-data.json'), JSON.stringify({
    users: [user],
    sessions: {
      [sessionHashOne]: { userId, createdAt: clock - 1000, expiresAt: clock + 1000000 },
      [sessionHashTwo]: { userId, createdAt: clock - 500, expiresAt: clock + 1000000 },
    },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'cloud-data.json'), JSON.stringify({
    linkedAccounts: { install_a: { beatgalerAccountId: userId, storageChatId: '-100123', storageChatTitle: 'Private' } },
    uploadedFiles: { f1: { beatgalerUserId: 'install_a', beatId: 'beat-a' } },
    beatTopics: { 'install_a:beat-a': { messageThreadId: 7 } },
    pendingTopicDeletes: { 'install_a:beat-b': { beatId: 'beat-b' } },
    messageRedirects: { 'install_a:1': 2 },
  }, null, 2));

  const deliveries = [];
  const capabilityRevokes = [];
  let randomCounter = 1;
  const deterministicRandom = size => {
    const buffer = Buffer.alloc(size);
    buffer.fill(randomCounter++ % 251 || 1);
    return buffer;
  };
  const signed = options => resolveRequest(req(options), { dataDir: dir, now: () => clock });
  const runtime = createAccountLifecycleRuntime({
    dataDir: dir,
    pool: emailPool,
    now: () => clock,
    randomBytes: deterministicRandom,
    env: {
      BEATGALER_ACCOUNT_TOMBSTONE_RETENTION_DAYS: '30',
      BEATGALER_EMAIL_VERIFY_TTL_MS: String(10 * 60 * 1000),
      BEATGALER_PASSWORD_RESET_TTL_MS: String(10 * 60 * 1000),
      BEATGALER_REAUTH_TTL_MS: String(5 * 60 * 1000),
    },
    emailNotifier: async message => { deliveries.push(message); },
    getCapabilityStore: () => ({
      async revokeAuthSession(input) { capabilityRevokes.push(input); return 1; },
    }),
  });

  {
    const unknownRes = makeRes();
    await runtime.api.password.requestPasswordReset(req({ body: { email: 'nobody@example.com' }, pathName: '/auth/password/reset/request' }), unknownRes);
    const existingRes = makeRes();
    await runtime.api.password.requestPasswordReset(req({ body: { email: 'life@example.com' }, pathName: '/auth/password/reset/request' }), existingRes);
    assert.equal(unknownRes.statusCode, 202);
    assert.equal(existingRes.statusCode, 202);
    assert.equal(unknownRes.body.message, existingRes.body.message);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].kind, 'password_reset');
    assert.equal(JSON.stringify(runtime.api.state.stateSnapshot()).includes(deliveries[0].token), false);
  }

  {
    const resetToken = deliveries[0].token;
    const resetRes = makeRes();
    await runtime.api.password.completePasswordReset(req({
      body: { token: resetToken, newPassword: 'new-password-123' },
      pathName: '/auth/password/reset/complete',
    }), resetRes);
    assert.equal(resetRes.statusCode, 200);
    assert.equal(resetRes.body.sessions_revoked, true);
    assert.equal(capabilityRevokes.length, 2);
    assert.deepEqual(new Set(capabilityRevokes.map(row => row.authSessionHash)), new Set([sessionHashOne, sessionHashTwo]));
    const override = runtime.passwordOverrideForUser(userId);
    assert.ok(override?.passwordHash);
    assert.equal(await passwordKdf.verifyPassword('new-password-123', { ...user, ...override }), true);
    assert.equal(await passwordKdf.verifyPassword('old-password', { ...user, ...override }), false);
    passwordKdf.setPasswordAuthorityResolver(userKey => userKey === userId ? runtime.passwordOverrideForUser(userKey) : null);
    assert.equal(await passwordKdf.verifyPassword('new-password-123', user), true);
    assert.equal(await passwordKdf.verifyPassword('old-password', user), false);
    passwordKdf.setPasswordAuthorityResolver(null);
    const reused = makeRes();
    await runtime.api.password.completePasswordReset(req({
      body: { token: resetToken, newPassword: 'another-password' },
      pathName: '/auth/password/reset/complete',
    }), reused);
    assert.equal(reused.statusCode, 400);
    assert.equal(reused.body.code, 'PASSWORD_RESET_INVALID');
    assert.equal(Object.keys(runtime.api.state.accountsSnapshot().sessions).length, 0);
  }

  {
    const emailToken = runtime._test.issueTestToken({ kind: 'email_verification', user, email: user.email });
    assert.equal(JSON.stringify(runtime.api.state.stateSnapshot()).includes(emailToken), false);
    const verifiedRes = makeRes();
    await runtime.api.email.confirmEmailVerification(req({ body: { token: emailToken }, pathName: '/auth/email/verification/confirm' }), verifiedRes);
    assert.equal(verifiedRes.statusCode, 200);
    assert.equal(verifiedRes.body.verified, true);
    const again = makeRes();
    await runtime.api.email.confirmEmailVerification(req({ body: { token: emailToken }, pathName: '/auth/email/verification/confirm' }), again);
    assert.equal(again.statusCode, 400);
    assert.equal((await runtime._test.publicStatusForUser(user)).email_verified, true);
    assert.equal(runtime.api.state.stateSnapshot().email_verified, undefined);

    const expired = runtime._test.issueTestToken({ kind: 'email_verification', user, email: user.email });
    clock += 11 * 60 * 1000;
    const expiredRes = makeRes();
    await runtime.api.email.confirmEmailVerification(req({ body: { token: expired }, pathName: '/auth/email/verification/confirm' }), expiredRes);
    assert.equal(expiredRes.statusCode, 400);
    clock -= 11 * 60 * 1000;
  }

  let recoveryCode;
  {
    const codes = runtime._test.generateRecoveryCodes(userId);
    assert.equal(codes.length, 8);
    recoveryCode = codes[0];
    assert.ok(recoveryCode.startsWith(RECOVERY_PREFIX));
    assert.equal(JSON.stringify(runtime.api.state.stateSnapshot()).includes(recoveryCode), false);
    assert.equal(runtime._test.validateRecoveryCode(userId, recoveryCode), true);
    assert.equal(runtime._test.validateRecoveryCode(userId, recoveryCode, { consume: true }), true);
    assert.equal(runtime._test.validateRecoveryCode(userId, recoveryCode), false);
    recoveryCode = codes[1];
  }

  fs.writeFileSync(path.join(dir, 'accounts-data.json'), JSON.stringify({
    users: [user],
    sessions: { [sessionHashOne]: { userId, createdAt: clock - 1000, expiresAt: clock + 1000000 } },
  }, null, 2));
  runtime._test.revokedSessionHashes.delete(sessionHashOne);

  let reauthToken;
  {
    const reauthRes = makeRes();
    await runtime.api.session.reauthenticate(await signed({
      token: sessionOne,
      body: { password: 'new-password-123', recoveryCode },
      pathName: '/auth/reauth',
    }), reauthRes);
    assert.equal(reauthRes.statusCode, 200);
    assert.match(reauthRes.body.reauth_token, /^reauth_/);
    reauthToken = reauthRes.body.reauth_token;
    assert.equal(runtime._test.validateRecoveryCode(userId, recoveryCode), false);
  }

  {
    const exportRes = makeRes();
    await runtime.api.data.exportAccount(await signed({ token: sessionOne, body: { reauthToken }, pathName: '/auth/account/export' }), exportRes);
    assert.equal(exportRes.statusCode, 200);
    const serialized = JSON.stringify(exportRes.body);
    assert.equal(serialized.includes(passwordHash), false);
    assert.equal(serialized.includes('must-not-export'), false);
    assert.equal(serialized.includes(user.mfaSecret), false);
    assert.equal(exportRes.body.export.providers[0].provider, 'google');
  }

  {
    const replayRes = makeRes();
    await runtime.api.data.exportAccount(await signed({ token: sessionOne, body: { reauthToken } }), replayRes);
    assert.equal(replayRes.statusCode, 401);
    assert.equal(replayRes.body.code, 'REAUTH_REQUIRED');
  }

  {
    const codes = runtime._test.generateRecoveryCodes(userId);
    const reauthRes = makeRes();
    await runtime.api.session.reauthenticate(await signed({
      token: sessionOne,
      body: { password: 'new-password-123', recoveryCode: codes[0] },
      pathName: '/auth/reauth',
    }), reauthRes);
    reauthToken = reauthRes.body.reauth_token;
  }

  {
    const beforeRevokes = capabilityRevokes.length;
    const deleteRes = makeRes();
    await runtime.api.data.deleteAccount(await signed({ token: sessionOne, body: { reauthToken }, pathName: '/auth/account/delete' }), deleteRes);
    assert.equal(deleteRes.statusCode, 200);
    assert.equal(deleteRes.body.deleted, true);
    assert.equal(deleteRes.body.receipt.retention_days, 30);
    assert.match(deleteRes.body.receipt.id, /^delete_/);
    assert.ok(capabilityRevokes.length > beforeRevokes);
    const accounts = readJson(path.join(dir, 'accounts-data.json'));
    assert.equal(accounts.users.some(row => row.id === userId), false);
    assert.equal(Object.values(accounts.sessions || {}).some(row => row.userId === userId), false);
    const cloud = readJson(path.join(dir, 'cloud-data.json'));
    assert.equal(Object.keys(cloud.linkedAccounts || {}).includes('install_a'), false);
    assert.equal(Object.keys(cloud.uploadedFiles || {}).includes('f1'), false);
    const lifecycle = runtime.api.state.stateSnapshot();
    assert.ok(lifecycle.tombstones[userId]);
    assert.equal(JSON.stringify(lifecycle.tombstones[userId]).includes(user.email), false);
  }

  {
    const blockedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-retention-required-'));
    const blockedToken = 'blocked-session';
    const blockedHash = sha256(blockedToken);
    const blockedSalt = 'ffeeddccbbaa99887766554433221100';
    const blockedPasswordHash = await passwordKdf.hashPassword('blocked-password', blockedSalt);
    fs.writeFileSync(path.join(blockedDir, 'accounts-data.json'), JSON.stringify({
      users: [{ id: 'usr_blocked', username: 'blocked#0001', email: 'blocked@example.com', passwordSalt: blockedSalt, passwordHash: blockedPasswordHash }],
      sessions: { [blockedHash]: { userId: 'usr_blocked', createdAt: clock - 1, expiresAt: clock + 100000 } },
    }));
    const blockedRuntime = createAccountLifecycleRuntime({
      dataDir: blockedDir,
      now: () => clock,
      env: {},
      getCapabilityStore: () => ({ revokeAuthSession: async () => 1 }),
    });
    assert.equal(blockedRuntime.deliveryConfigured, false);
    assert.equal(blockedRuntime.retentionConfigured, false);
    const grant = blockedRuntime.api.session.issueReauth('usr_blocked', blockedHash, 'password');
    const blockedRes = makeRes();
    await blockedRuntime.api.data.deleteAccount(req({ token: blockedToken, body: { reauthToken: grant } }), blockedRes);
    assert.equal(blockedRes.statusCode, 503);
    assert.equal(blockedRes.body.code, 'ACCOUNT_RETENTION_POLICY_REQUIRED');
    assert.equal(blockedRuntime.api.state.accountsSnapshot().users.length, 1);
    fs.rmSync(blockedDir, { recursive: true, force: true });
  }

  {
    const providerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-provider-reauth-'));
    const providerToken = 'provider-session';
    const providerHash = sha256(providerToken);
    fs.writeFileSync(path.join(providerDir, 'accounts-data.json'), JSON.stringify({
      users: [{ id: 'usr_provider', username: 'provider#0001', email: 'provider@example.com', providers: { google: { id: 'g' } } }],
      sessions: { [providerHash]: { userId: 'usr_provider', createdAt: clock - 1, expiresAt: clock + 100000 } },
    }));
    const providerRuntime = createAccountLifecycleRuntime({ dataDir: providerDir, now: () => clock, env: {} });
    const providerRes = makeRes();
    await providerRuntime.api.session.reauthenticate(await resolveRequest(req({ token: providerToken, body: {} }), { dataDir: providerDir, now: () => clock }), providerRes);
    assert.equal(providerRes.statusCode, 409);
    assert.equal(providerRes.body.code, 'PROVIDER_REAUTH_REQUIRED');
    fs.rmSync(providerDir, { recursive: true, force: true });
  }

  {
    const authorityDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-password-authority-'));
    const authorityUserId = 'usr_authority';
    const authorityOldSalt = '11112222333344445555666677778888';
    const authorityOldHash = await passwordKdf.hashPassword('authority-old', authorityOldSalt);
    const authoritySession = 'authority-session';
    const authoritySessionHash = sha256(authoritySession);
    const authorityUser = {
      id: authorityUserId,
      username: 'authority#0001',
      email: 'authority@example.com',
      passwordSalt: authorityOldSalt,
      passwordHash: authorityOldHash,
    };
    fs.writeFileSync(path.join(authorityDir, 'accounts-data.json'), JSON.stringify({
      users: [authorityUser],
      sessions: { [authoritySessionHash]: { userId: authorityUserId, createdAt: clock - 1, expiresAt: clock + 100000 } },
    }));
    const authorityRuntime = createAccountLifecycleRuntime({
      dataDir: authorityDir,
      now: () => clock,
      env: {},
      getCapabilityStore: () => ({ revokeAuthSession: async () => 1 }),
    });
    installLifecyclePasswordAuthority(authorityRuntime);
    {
      // M7.5b-B8: una segunda instalación sobre el mismo runtime no vuelve a parchear.
      const installedComplete = authorityRuntime.api.password.completePasswordReset;
      const installedFilter = authorityRuntime.api.state.filterAccountsValue;
      const originalProvide = authorityRuntime.provide;
      let provideCalls = 0;
      authorityRuntime.provide = (...args) => { provideCalls += 1; return originalProvide(...args); };
      assert.equal(installLifecyclePasswordAuthority(authorityRuntime), authorityRuntime);
      authorityRuntime.provide = originalProvide;
      assert.equal(provideCalls, 0, 'second install must not patch the runtime again');
      assert.equal(authorityRuntime.api.password.completePasswordReset, installedComplete);
      assert.equal(authorityRuntime.api.state.filterAccountsValue, installedFilter);
    }
    const resetToken = authorityRuntime._test.issueTestToken({ kind: 'password_reset', user: authorityUser, email: authorityUser.email });
    const resetRes = makeRes();
    await authorityRuntime.api.password.completePasswordReset(req({ body: { token: resetToken, newPassword: 'authority-reset' } }), resetRes);
    assert.equal(resetRes.statusCode, 200);
    const resetOverride = authorityRuntime.passwordOverrideForUser(authorityUserId);
    assert.ok(resetOverride?.passwordHash);
    assert.equal(resetOverride.previousPasswordHash, authorityOldHash);

    const staleWrite = authorityRuntime.api.state.filterAccountsValue({ users: [{ ...authorityUser }], sessions: {} });
    assert.equal(staleWrite.users[0].passwordHash, resetOverride.passwordHash, 'stale in-memory password cannot revert a completed reset');
    assert.ok(authorityRuntime.passwordOverrideForUser(authorityUserId));

    const laterSalt = '99990000aaaabbbbccccddddeeeeffff';
    const laterHash = await passwordKdf.hashPassword('authority-later', laterSalt);
    const later = { passwordSalt: laterSalt, passwordHash: laterHash };
    // X131: a different hash in a snapshot proves nothing. A later change supersedes the reset by committing explicitly.
    const unknownWrite = authorityRuntime.api.state.filterAccountsValue({ users: [{ ...authorityUser, ...later }], sessions: {} });
    assert.equal(unknownWrite.users[0].passwordHash, resetOverride.passwordHash, 'a snapshot alone cannot replace the reset password');

    // X135: the change commits only with a live session of the same account and the password it verified still current.
    const laterSession = 'authority-later-session';
    fs.writeFileSync(path.join(authorityDir, 'accounts-data.json'), JSON.stringify({
      users: [authorityUser],
      sessions: Object.fromEntries([authoritySession, laterSession]
        .map(token => [sha256(token), { userId: authorityUserId, createdAt: clock - 1, expiresAt: clock + 100000 }])),
    }));
    passwordKdf.setPasswordAuthorityResolver(id => authorityRuntime.passwordOverrideForUser(id));
    const signedAuthority = token => resolveRequest(req({ token }), { dataDir: authorityDir, now: () => clock });
    const change = async (token, user = authorityUser, verified = resetOverride) => authorityRuntime.commitPasswordChange({
      req: await signedAuthority(token), user, verified: { passwordHash: verified.passwordHash }, next: later,
    });
    assert.equal(await change(laterSession, { ...authorityUser, id: 'usr_someone_else' }), 'SESSION', 'the session belongs to another account');
    assert.equal(await change(authoritySession), 'SESSION', 'the reset revoked this session');
    assert.equal(await change(laterSession, authorityUser, authorityUser), 'PASSWORD', 'the password replaced by the reset no longer changes it');
    assert.equal(await change(laterSession), null);
    assert.equal(await change(laterSession), 'PASSWORD', 'the verified password is no longer the current one');
    passwordKdf.setPasswordAuthorityResolver(null);
    const newerWrite = authorityRuntime.api.state.filterAccountsValue({ users: [{ ...authorityUser }], sessions: {} });
    assert.equal(newerWrite.users[0].passwordHash, laterHash, 'the committed change wins over the stale snapshot');
    assert.equal(readJson(authorityRuntime.api.state.stateFile).password_overrides[authorityUserId].passwordHash, laterHash);
    fs.rmSync(authorityDir, { recursive: true, force: true });
  }

  {
    // X130/X131: a reset stores its password only after revoking the sessions; until then only it signs in, a failure
    // leaves the previous one and a later reset wins over an earlier one still revoking.
    const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-reset-race-'));
    const raceUserId = 'usr_race';
    const raceSalt = '0123456789abcdef0123456789abcdef';
    const raceUser = { id: raceUserId, username: 'race', email: 'race@example.com', passwordSalt: raceSalt,
      passwordHash: await passwordKdf.hashPassword('race-old', raceSalt) };
    const raceSession = 'race-session';
    fs.writeFileSync(path.join(raceDir, 'accounts-data.json'), JSON.stringify({
      users: [raceUser], sessions: { [sha256(raceSession)]: { userId: raceUserId, createdAt: clock - 1, expiresAt: clock + 100000 } },
    }));
    const gates = [];
    const getCapabilityStore = () => ({ revokeAuthSession: () => { const gate = Promise.withResolvers(); gates.push(gate); return gate.promise; } });
    // The same authority as in the Cloud: session-security adds its sign-outs as one more rejection list.
    const raceSessions = createSessionAuthority(createJsonSessionPort({ dataDir: raceDir, now: () => clock, getCapabilityStore }));
    const signedOut = new Set();
    raceSessions.rejectWhen(hash => signedOut.has(hash));
    const mailed = [];
    const raceRuntime = createAccountLifecycleRuntime({
      dataDir: raceDir, now: () => clock, env: {}, getCapabilityStore, sessions: raceSessions,
      emailNotifier: async message => { mailed.push(message.token); },
    });
    installLifecyclePasswordAuthority(raceRuntime);
    passwordKdf.setPasswordAuthorityResolver(id => raceRuntime.passwordOverrideForUser(id));
    const stored = () => readJson(raceRuntime.api.state.stateFile).password_overrides?.[raceUserId]?.passwordHash ?? null;
    const reset = async newPassword => {
      await raceRuntime.api.password.requestPasswordReset(req({ body: { email: raceUser.email } }), makeRes());
      const res = makeRes();
      return { res, done: raceRuntime.api.password.completePasswordReset(req({ body: { token: mailed.pop(), newPassword } }), res) };
    };
    const signs = password => passwordKdf.verifyPassword(password, raceUser);
    const nextGate = async () => { while (!gates.length) await new Promise(resolve => setImmediate(resolve)); return gates.shift(); };

    const commitWithSession = async () => raceRuntime.commitPasswordChange({
      req: await resolveRequest(req({ token: raceSession }), { dataDir: raceDir, now: () => clock }),
      user: raceUser, verified: passwordKdf.currentCredential(raceUser), next: { passwordSalt: raceSalt, passwordHash: 'x' },
    });
    // X135: a sign-out that finished while hashing also stops the change.
    signedOut.add(sha256(raceSession));
    assert.equal(await commitWithSession(), 'SESSION', 'the session was closed meanwhile');
    signedOut.clear();

    const failing = await reset('race-failed');
    const failingGate = await nextGate();
    assert.deepEqual([await signs('race-failed'), await signs('race-old'), stored()], [true, false, null], 'pending: only the new one, not stored');
    assert.equal(await commitWithSession(), 'PASSWORD', 'no change commits over a reset that is still revoking');
    failingGate.reject(new Error('revocation failed'));
    await failing.done;
    assert.equal(failing.res.statusCode, 503);
    assert.deepEqual([await signs('race-old'), await signs('race-failed'), stored()], [true, false, null], 'a failed reset changes nothing');

    const first = await reset('race-first');
    const firstGate = await nextGate();
    const second = await reset('race-second');
    (await nextGate()).resolve(1);
    await second.done;
    assert.equal(second.res.statusCode, 200);
    firstGate.resolve(1);
    await first.done;
    assert.equal(first.res.statusCode, 503, 'the earlier reset was superseded');
    assert.deepEqual([await signs('race-second'), await signs('race-first'), await signs('race-old')], [true, false, false]);
    assert.ok(stored());

    // X131 (main 88122fb): an email change confirmed while the reset revokes sessions makes the reset link stale.
    const writeAccounts = (email, token) => fs.writeFileSync(path.join(raceDir, 'accounts-data.json'), JSON.stringify({
      users: [{ ...raceUser, email }],
      sessions: { [sha256(token)]: { userId: raceUserId, createdAt: clock - 1, expiresAt: clock + 100000 } },
    }));
    writeAccounts(raceUser.email, 'race-live-one');
    const moved = await reset('race-moved');
    const movedGate = await nextGate();
    writeAccounts('moved@example.com', 'race-live-one');
    movedGate.resolve(1);
    await moved.done;
    assert.equal(moved.res.statusCode, 503, 'the reset belonged to the previous email');
    assert.deepEqual([await signs('race-second'), await signs('race-moved')], [true, false]);

    // Reauthentication (main 88122fb): a reset or a sign-out finished while hashing denies the grant.
    // The KDF itself is held (crypto.scrypt), after the password to compare was read: as when it is slow.
    const originalScrypt = crypto.scrypt;
    const reauthDuring = async (token, during) => {
      writeAccounts('moved@example.com', token);
      const held = Promise.withResolvers();
      const reached = Promise.withResolvers();
      const res = makeRes();
      const request = await resolveRequest(req({ token, body: { password: 'race-second' } }), { dataDir: raceDir, now: () => clock });
      crypto.scrypt = (...args) => { crypto.scrypt = originalScrypt; reached.resolve(); held.promise.then(() => originalScrypt(...args)); };
      const reauth = raceRuntime.api.session.reauthenticate(request, res);
      await reached.promise;
      const after = await during();
      held.resolve();
      await reauth;
      await after?.();
      return res;
    };
    const quiet = await reauthDuring('race-live-two', async () => {});
    assert.equal(quiet.statusCode, 200, 'nothing changed: the grant is issued');
    const signedOutMeanwhile = await reauthDuring('race-live-three', async () => { signedOut.add(sha256('race-live-three')); });
    assert.deepEqual([signedOutMeanwhile.statusCode, signedOutMeanwhile.body.code], [401, 'SESSION_REQUIRED']);
    const resetMeanwhile = await reauthDuring('race-live-four', async () => {
      await raceRuntime.api.password.requestPasswordReset(req({ body: { email: 'moved@example.com' } }), makeRes());
      const res = makeRes();
      const done = raceRuntime.api.password.completePasswordReset(req({ body: { token: mailed.pop(), newPassword: 'race-latest' } }), res);
      const gate = await nextGate(); // The reset is pending: only its password is current.
      return async () => { gate.resolve(1); await done; assert.equal(res.statusCode, 200); };
    });
    assert.deepEqual([resetMeanwhile.statusCode, resetMeanwhile.body.code], [401, 'REAUTH_FAILED'], 'the verified password is no longer current');
    passwordKdf.setPasswordAuthorityResolver(null);
    fs.rmSync(raceDir, { recursive: true, force: true });
  }

  {
    // B8: el filtro de persistencia falla cerrado; nunca escribe contenido sin filtrar.
    const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-filter-fail-closed-'));
    const marker = Symbol.for('beatgaler.accountLifecyclePersistenceFilter');
    const failRuntime = createAccountLifecycleRuntime({ dataDir: failDir, now: () => clock, env: {} });
    failRuntime.provide({ filterAccountsValue() { throw new Error('boom user@example.com'); } });
    failRuntime.installPersistenceFilter();
    try {
      const accountsTmp = path.join(failDir, 'accounts-data.json.tmp');
      const cloudTmp = path.join(failDir, 'cloud-data.json.tmp');
      const unfiltered = JSON.stringify({ users: [{ id: 'deleted-user', email: 'user@example.com' }], sessions: {} });
      assert.throws(() => fs.writeFileSync(accountsTmp, unfiltered, 'utf8'), error => {
        assert.equal(error.code, 'ACCOUNT_LIFECYCLE_FILTER_FAILED');
        assert.equal(String(error.message).includes('user@example.com'), false);
        return true;
      });
      assert.equal(fs.existsSync(accountsTmp), false, 'filter failure must not persist unfiltered accounts');
      assert.throws(() => fs.writeFileSync(cloudTmp, '{not json', 'utf8'), { code: 'ACCOUNT_LIFECYCLE_FILTER_FAILED' });
      assert.equal(fs.existsSync(cloudTmp), false, 'unparseable cloud data must not be persisted');
      const finalFile = path.join(failDir, 'accounts-data.json');
      fs.writeFileSync(finalFile, '{"keep":true}', 'utf8');
      assert.throws(() => fs.writeFileSync(accountsTmp, unfiltered, 'utf8'), { code: 'ACCOUNT_LIFECYCLE_FILTER_FAILED' });
      assert.throws(() => { fs.writeFileSync(accountsTmp, unfiltered, 'utf8'); fs.renameSync(accountsTmp, finalFile); });
      assert.equal(fs.readFileSync(finalFile, 'utf8'), '{"keep":true}', 'atomic write leaves the final file unchanged');
      const other = path.join(failDir, 'other.json');
      fs.writeFileSync(other, '{not json', 'utf8');
      assert.equal(fs.readFileSync(other, 'utf8'), '{not json', 'unrelated files are not parsed or altered');
    } finally {
      const filterState = fs[marker];
      if (filterState) { fs.writeFileSync = filterState.original; delete fs[marker]; }
      fs.rmSync(failDir, { recursive: true, force: true });
    }
  }

  fs.rmSync(dir, { recursive: true, force: true });
  await testSharedRevocation(clock);
  console.log('account-lifecycle: PASS');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
