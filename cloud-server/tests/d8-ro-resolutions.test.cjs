'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createAccountLifecycleRuntime } = require('../account-lifecycle');
const { createEmailVerificationFakePool } = require('./email-verification-fake-pool.cjs');
const { createJsonSessionPort } = require('../identity-sessions-json');
const { createSessionAuthority } = require('../session-authority');
const { resolveRequest } = require('./helpers/session-fixtures.cjs');
const {
  EMAIL_TEMPLATES,
  renderAccountEmail,
  signedSesRequest,
  createSesEmailNotifier,
} = require('../account-email-ses');
const {
  d8LifecycleEnv,
  installImmediateAccountDeletion,
  createProviderReauthCoordinator,
} = require('../d8-ro-resolutions');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function response() {
  return {
    statusCode: 200,
    body: null,
    sent: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    send(value) { this.sent = value; return this; },
  };
}

function request({ token = '', body = {}, query = {}, params = {} } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return { method: 'POST', path: '/', url: '/', headers, body, query, params };
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

async function runSesContract() {
  assert.equal(EMAIL_TEMPLATES.email_verification.name, 'VERIFY_EMAIL');
  assert.equal(EMAIL_TEMPLATES.password_reset.name, 'RESET_PASSWORD');
  const verify = renderAccountEmail('email_verification', 'verify_secret_code', '2030-01-01T00:00:00.000Z');
  assert.equal(verify.template_name, 'VERIFY_EMAIL');
  const signed = signedSesRequest({
    region: 'us-east-1',
    fromEmail: 'security@example.com',
    to: 'user@example.com',
    content: verify,
    credentials: {
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'secret-example-value',
      sessionToken: 'session-example',
    },
    now: new Date('2030-01-02T03:04:05.000Z'),
  });
  assert.match(signed.headers.Authorization, /\/20300102\/us-east-1\/ses\/aws4_request/);
  assert.equal(signed.body.includes('secret-example-value'), false);
  const payload = JSON.parse(signed.body);
  assert.equal(payload.EmailTags[0].Value, 'VERIFY_EMAIL');

  assert.throws(() => createSesEmailNotifier({
    env: { NODE_ENV: 'production' },
    credentialsProvider: async () => ({}),
  }), error => error?.code === 'SES_CONFIG_REQUIRED');

  const requests = [];
  const requestImpl = (options, callback) => {
    const req = new EventEmitter();
    req.write = body => { requests.push({ options, body }); };
    req.end = () => {
      const sesResponse = new EventEmitter();
      sesResponse.statusCode = 200;
      callback(sesResponse);
      process.nextTick(() => sesResponse.emit('end'));
    };
    req.destroy = error => req.emit('error', error);
    return req;
  };
  const notifier = createSesEmailNotifier({
    env: {
      NODE_ENV: 'production',
      BEATGALER_SES_REGION: 'us-west-2',
      BEATGALER_SES_FROM_EMAIL: 'security@beatgaler.example',
    },
    credentialsProvider: async () => ({ accessKeyId: 'AKID', secretAccessKey: 'SECRET' }),
    requestImpl,
    now: () => new Date('2031-05-06T07:08:09.000Z'),
  });
  const delivered = await notifier({
    kind: 'password_reset',
    to: 'person@example.com',
    token: 'reset_one_time_value',
    expires_at: '2031-05-06T07:23:09.000Z',
  });
  assert.equal(delivered.provider, 'amazon_ses');
  assert.equal(delivered.template, 'RESET_PASSWORD');
  assert.equal(JSON.parse(requests[0].body).EmailTags[0].Value, 'RESET_PASSWORD');
}

async function main() {
  await runSesContract();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-d8-ro-'));
  const clock = 1_900_000_000_000;
  const userId = 'usr_provider_only';
  const sessionOne = 'session-one';
  const sessionTwo = 'session-two';
  const sessionHashOne = sha256(sessionOne);
  const sessionHashTwo = sha256(sessionTwo);

  writeJson(path.join(dir, 'accounts-data.json'), {
    users: [{
      id: userId,
      username: 'provider#0001',
      email: 'provider@example.com',
      passwordSalt: null,
      passwordHash: null,
      providers: {
        google: { id: 'google-subject-1', email: 'provider@example.com' },
        x: { id: 'x-subject-1', username: 'provider_x' },
      },
    }],
    sessions: {
      [sessionHashOne]: { userId, createdAt: clock - 10, expiresAt: clock + 1000000 },
      [sessionHashTwo]: { userId, createdAt: clock - 5, expiresAt: clock + 1000000 },
    },
  });
  writeJson(path.join(dir, 'cloud-data.json'), {
    linkedAccounts: {
      install_a: { beatgalerAccountId: userId, storageChatId: '-100123' },
    },
    uploadedFiles: {
      file_a: { beatgalerUserId: 'install_a', beatId: 'beat-a' },
    },
    beatTopics: { 'install_a:beat-a': { messageThreadId: 7 } },
  });
  writeJson(path.join(dir, 'account-lifecycle-state.json'), {
    version: 1,
    tokens: {},
    email_verified: {},
    recovery: {},
    reauth: {},
    password_overrides: {},
    revoked_session_hashes: [],
    notifications: {},
    tombstones: {
      legacy_deleted: {
        receipt_id: 'legacy',
        subject_hash: sha256('legacy'),
        deleted_at: '2029-01-01T00:00:00.000Z',
        purge_at: '2029-01-01T00:00:00.000Z',
        retention_days: 0,
      },
    },
  });

  const port = createJsonSessionPort({ dataDir: dir, now: () => clock });
  // `resolveFault` sustituye la respuesta de la autoridad en el callback.
  let resolveFault = null;
  const sessions = createSessionAuthority({ ...port, resolve: hash => (resolveFault ? resolveFault(hash) : port.resolve(hash)) });
  const signed = options => resolveRequest(request(options), { dataDir: dir, now: () => clock });
  const capabilityRevokes = [];
  const runtime = createAccountLifecycleRuntime({
    dataDir: dir,
    pool: createEmailVerificationFakePool([{ id: userId, email: 'provider@example.com' }]),
    env: d8LifecycleEnv({}),
    now: () => clock,
    getCapabilityStore: () => ({
      async revokeAuthSession(input) { capabilityRevokes.push(input); return 1; },
    }),
  });
  installImmediateAccountDeletion(runtime, { now: () => clock, randomBytes: size => Buffer.alloc(size, 7) });
  {
    // M7.5b-B8: una segunda instalación sobre el mismo runtime no vuelve a parchear
    // (ni sustituye el borrado ni sus opciones).
    const installedDelete = runtime.api.data.deleteAccount;
    const originalProvide = runtime.provide;
    let provideCalls = 0;
    runtime.provide = (...args) => { provideCalls += 1; return originalProvide(...args); };
    assert.equal(installImmediateAccountDeletion(runtime, { now: () => clock, randomBytes: size => Buffer.alloc(size, 9) }), runtime);
    runtime.provide = originalProvide;
    assert.equal(provideCalls, 0, 'second install must not patch the runtime again');
    assert.equal(runtime.api.data.deleteAccount, installedDelete);
  }
  assert.equal(runtime.retentionConfigured, true);
  assert.deepEqual(runtime.api.state.stateSnapshot().tombstones, {}, 'legacy recoverable tombstones must be purged');

  const env = {
    BEATGALER_OAUTH_PUBLIC_BASE: 'https://api.beatgaler.example',
    GOOGLE_CLIENT_ID: 'google-client',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    X_CLIENT_ID: 'x-client',
    X_CLIENT_SECRET: 'x-secret',
  };
  let googleIdentity = 'google-subject-1';
  let xIdentity = 'x-subject-1';
  const fetchImpl = async url => {
    const target = String(url);
    if (target.includes('oauth2.googleapis.com/token') || target.includes('api.x.com/2/oauth2/token')) {
      return {
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ access_token: 'fresh-provider-access' }); },
      };
    }
    if (target.includes('openidconnect.googleapis.com')) {
      return { ok: true, status: 200, async json() { return { sub: googleIdentity }; } };
    }
    if (target.includes('api.x.com/2/users/me')) {
      return { ok: true, status: 200, async json() { return { data: { id: xIdentity } }; } };
    }
    throw new Error(`Unexpected URL ${target}`);
  };
  let randomCounter = 1;
  const randomBytes = size => Buffer.alloc(size, (randomCounter++ % 250) + 1);
  const coordinator = createProviderReauthCoordinator(runtime, {
    env,
    fetchImpl,
    now: () => clock,
    randomBytes,
    sessions,
  });

  const googleStart = response();
  coordinator.start(await signed({
    token: sessionOne,
    body: { purpose: 'reauth', provider: 'google' },
  }), googleStart, () => { throw new Error('reauth start must be handled'); });
  assert.equal(googleStart.statusCode, 200);
  assert.equal(googleStart.body.purpose, 'reauth');
  assert.match(googleStart.body.authorization_url, /prompt=login/);
  const googleState = new URL(googleStart.body.authorization_url).searchParams.get('state');

  const googleCallback = response();
  await coordinator.callback(request({
    query: { state: googleState, code: 'google-code' },
    params: { provider: 'google' },
  }), googleCallback, () => { throw new Error('reauth callback must be handled'); });
  assert.equal(googleCallback.statusCode, 200);

  const wrongSessionPoll = response();
  coordinator.poll(await signed({
    token: sessionTwo,
    body: { flowId: googleStart.body.flow_id },
  }), wrongSessionPoll, () => { throw new Error('completed reauth poll must be handled'); });
  assert.equal(wrongSessionPoll.statusCode, 401);
  assert.equal(wrongSessionPoll.body.code, 'REAUTH_SCOPE_DENIED');

  const googleStart2 = response();
  coordinator.start(await signed({
    token: sessionOne,
    body: { purpose: 'reauth', provider: 'google' },
  }), googleStart2, () => {});
  const googleState2 = new URL(googleStart2.body.authorization_url).searchParams.get('state');
  const googleCallback2 = response();
  await coordinator.callback(request({
    query: { state: googleState2, code: 'google-code-2' },
    params: { provider: 'google' },
  }), googleCallback2, () => {});
  const googlePoll = response();
  coordinator.poll(await signed({
    token: sessionOne,
    body: { flowId: googleStart2.body.flow_id },
  }), googlePoll, () => {});
  assert.equal(googlePoll.statusCode, 200);
  assert.match(googlePoll.body.reauth_token, /^reauth_/);

  const consumed = runtime.api.session.consumeReauth(await signed({ token: sessionOne }), googlePoll.body.reauth_token);
  assert.equal(consumed.ok, true);
  assert.equal(consumed.method, 'oauth:google');

  const xStart = response();
  coordinator.start(await signed({
    token: sessionOne,
    body: { purpose: 'reauth', provider: 'x' },
  }), xStart, () => {});
  const xUrl = new URL(xStart.body.authorization_url);
  assert.equal(xUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(xUrl.searchParams.get('code_challenge'));
  const xCallback = response();
  await coordinator.callback(request({
    query: { state: xUrl.searchParams.get('state'), code: 'x-code' },
    params: { provider: 'x' },
  }), xCallback, () => {});
  const xPoll = response();
  coordinator.poll(await signed({ token: sessionOne, body: { flowId: xStart.body.flow_id } }), xPoll, () => {});
  assert.equal(xPoll.statusCode, 200);
  assert.equal(xPoll.body.provider, 'x');

  googleIdentity = 'different-google-subject';
  const mismatchStart = response();
  coordinator.start(await signed({
    token: sessionOne,
    body: { purpose: 'reauth', provider: 'google' },
  }), mismatchStart, () => {});
  const mismatchState = new URL(mismatchStart.body.authorization_url).searchParams.get('state');
  const mismatchCallback = response();
  await coordinator.callback(request({
    query: { state: mismatchState, code: 'mismatch-code' },
    params: { provider: 'google' },
  }), mismatchCallback, () => {});
  assert.equal(mismatchCallback.statusCode, 400);
  const mismatchPoll = response();
  coordinator.poll(await signed({ token: sessionOne, body: { flowId: mismatchStart.body.flow_id } }), mismatchPoll, () => {});
  assert.equal(mismatchPoll.statusCode, 401);
  assert.equal(mismatchPoll.body.code, 'PROVIDER_REAUTH_MISMATCH');
  googleIdentity = 'google-subject-1';
  xIdentity = 'x-subject-1';

  // El callback revalida la sesión que inició el flujo. Si está revocada, es de otro usuario o la autoridad no responde, no hay grant.
  const revoked = async () => null;
  const foreign = async () => ({ user_id: 'usr_other' });
  const unavailable = async () => { throw new Error('pg down'); };
  for (const [fault, callbackStatus, pollStatus, code] of [
    [revoked, 400, 401, 'PROVIDER_REAUTH_FAILED'],
    [foreign, 400, 401, 'PROVIDER_REAUTH_FAILED'],
    [unavailable, 503, 503, 'SESSION_AUTHORITY_UNAVAILABLE'],
  ]) {
    const started = response();
    coordinator.start(await signed({ token: sessionOne, body: { purpose: 'reauth', provider: 'google' } }), started, () => {});
    resolveFault = fault;
    const callback = response();
    await coordinator.callback(request({
      query: { state: new URL(started.body.authorization_url).searchParams.get('state'), code: 'code' },
      params: { provider: 'google' },
    }), callback, () => {});
    resolveFault = null;
    assert.equal(callback.statusCode, callbackStatus);
    const poll = response();
    coordinator.poll(await signed({ token: sessionOne, body: { flowId: started.body.flow_id } }), poll, () => {});
    assert.equal(poll.statusCode, pollStatus);
    assert.equal(poll.body.code, code);
    assert.equal(poll.body.reauth_token, undefined);
  }

  const deleteGrant = runtime.api.session.issueReauth(userId, sessionHashOne, 'oauth:google');
  const deleteRes = response();
  await runtime.api.data.deleteAccount(await signed({
    token: sessionOne,
    body: { reauthToken: deleteGrant },
  }), deleteRes);
  assert.equal(deleteRes.statusCode, 200);
  assert.equal(deleteRes.body.deleted, true);
  assert.equal(deleteRes.body.receipt.retention_days, 0);
  assert.equal(deleteRes.body.receipt.recoverable_tombstone, false);
  assert.equal(deleteRes.body.receipt.purge_at, deleteRes.body.receipt.deleted_at);
  assert.deepEqual(runtime.api.state.stateSnapshot().tombstones, {});
  assert.equal(runtime.api.state.accountsSnapshot().users.some(user => user.id === userId), false);
  const cloudAfter = JSON.parse(fs.readFileSync(path.join(dir, 'cloud-data.json'), 'utf8'));
  assert.equal(Object.keys(cloudAfter.linkedAccounts || {}).includes('install_a'), false);
  assert.ok(capabilityRevokes.length >= 2);

  const persistedState = JSON.parse(fs.readFileSync(path.join(dir, 'account-lifecycle-state.json'), 'utf8'));
  assert.deepEqual(persistedState.tombstones, {}, 'no recoverable account tombstone may remain on disk');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('d8-ro-resolutions: PASS');
}

module.exports = { runD8RoResolutionsTests: main };

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
