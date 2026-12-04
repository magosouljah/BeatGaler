'use strict';

// X80-C U2: Direct containment decides only from the session resolved by P9-B and its installation link. It reads no
// accounts file, keeps no session bindings and writes nothing; sign-in, logout, disconnect and OAuth guard themselves.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHttpContainment, installHttpContainment, wrapHttpContainmentPost, wrapHttpContainmentGet } = require('../http-containment');

const START = 1_800_000_000_000;

function response() {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, body: null });
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; return res; };
  return res;
}

function fixture(t, env = { BEATGALER_UPLOAD_RATE_MAX: '3', BEATGALER_UPLOAD_CONCURRENCY: '1' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-containment-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = { now: START };
  const containment = createHttpContainment({ dataDir: dir, env, now: () => clock.now });
  // A request whose session P9-B already resolved, with the installation fields of `resolve`.
  function signed(userId, { installationId = 'own', owned = true, body = {}, headers = {} } = {}) {
    return { headers, body, beatgalerSessionSecurity: { ok: true, innerHash: `hash-${userId}`, userId,
      record: { user_id: userId, installation_id: installationId, installation_linked_at: installationId && owned ? new Date(1) : null } } };
  }
  async function run(guard, req) {
    const res = response();
    let passed = false;
    await guard(req, res, () => { passed = true; });
    return { res, passed, status: res.statusCode, error: res.body?.error };
  }
  return { dir, clock, containment, signed, run };
}

test('the resolved session authorizes its own linked installation and ignores the body', async t => {
  const { dir, containment, signed, run } = fixture(t);
  const own = signed('usr_a', { body: { beatgalerUserId: 'foreign' } });
  assert.equal((await run(containment.installationOwner, own)).passed, true);
  assert.deepEqual([own.body.beatgalerUserId, own.beatgalerAuthorizedInstallationId, own.beatgalerAuthorizedTenantId],
    ['own', 'own', 'usr_a']);
  for (const [req, status, error] of [
    [signed('usr_a', { installationId: null }), 403, 'This session is not bound to an authorized BeatGaler installation. Sign in again.'],
    [signed('usr_a', { owned: false }), 403, 'This installation is not authorized for the signed-in account.'],
    // No resolved session (absent, revoked, or an account with a tombstone, which `resolve` excludes).
    [{ headers: { authorization: 'Bearer token' }, body: {} }, 401, 'Session expired. Sign in again.'],
    [{ headers: {}, body: {}, beatgalerSessionSecurity: { ok: false } }, 401, 'Session expired. Sign in again.'],
  ]) {
    const result = await run(containment.installationOwner, req);
    assert.deepEqual([result.status, result.error, result.passed], [status, error, false]);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'no accounts, bindings or temporary file is written');
});

test('a hinted topic must belong to the authorized installation', async t => {
  const { dir, containment, signed, run } = fixture(t);
  fs.writeFileSync(path.join(dir, 'cloud-data.json'), JSON.stringify({ beatTopics: { 'own:beat-1': { messageThreadId: 7 } } }));
  assert.deepEqual((await run(containment.beatTopicOwner, signed('usr_a'))).status, 400);
  const foreign = await run(containment.beatTopicOwner, signed('usr_a', { body: { beatId: 'beat-1', telegramTopicId: 8 } }));
  assert.deepEqual([foreign.status, foreign.passed], [403, false]);
  assert.equal((await run(containment.beatTopicOwner, signed('usr_a', { body: { beatId: 'beat-1', telegramTopicId: 7 } }))).passed, true);
});

test('uploads keep the size, rate and concurrency limits before the file is accepted', async t => {
  const { containment, clock, signed, run } = fixture(t);
  const big = await run(containment.preUpload, signed('usr_a', { headers: { 'content-length': String(2_000_000_000) } }));
  assert.deepEqual([big.status, big.passed], [413, false]);
  const first = await run(containment.preUpload, signed('usr_a'));
  assert.equal(first.passed, true);
  const busy = await run(containment.preUpload, signed('usr_a'));
  assert.deepEqual([busy.status, busy.passed], [429, false]);
  first.res.emit('finish');
  const third = await run(containment.preUpload, signed('usr_a'));
  assert.equal(third.passed, true, 'the slot came back when the first upload finished');
  third.res.emit('close');
  const limited = await run(containment.preUpload, signed('usr_a'));
  assert.deepEqual([limited.status, limited.error], [429, 'Too many upload requests. Please retry shortly.']);
  clock.now += 60_000;
  assert.equal((await run(containment.preUpload, signed('usr_a'))).passed, true);
  const post = signed('usr_a');
  post.file = { size: 2_000_000_000 };
  assert.equal((await run(containment.postUpload, post)).status, 413);
});

test('the wrappers guard Direct routes only; account routes are left to their routers', () => {
  const ctx = { entries: {} };
  installHttpContainment(ctx, { dataDir: os.tmpdir(), env: {} });
  const register = (wrap, routePath, handlers) => wrap.call({ ctx, next: (_route, ...list) => list }, routePath, handlers);
  const handler = () => {};
  for (const route of ['/auth/register', '/auth/login', '/auth/session', '/auth/logout', '/auth/oauth/start',
    '/auth/oauth/poll', '/telegram/disconnect']) {
    assert.deepEqual(register(wrapHttpContainmentPost, route, [handler]), [handler], route);
  }
  assert.deepEqual(register(wrapHttpContainmentGet, '/auth/oauth/:provider/callback', [handler]), [handler]);
  const { containment } = ctx.entries.httpContainment;
  assert.deepEqual(register(wrapHttpContainmentPost, '/events/ticket', [handler]), [containment.installationOwner, handler]);
  assert.deepEqual(register(wrapHttpContainmentGet, '/telegram/connect/status', [handler]), [containment.installationOwner, handler]);
  assert.deepEqual(register(wrapHttpContainmentPost, '/library/upsert', [handler]), [containment.legacyLibraryUpsert]);
  const multer = () => {};
  assert.deepEqual(register(wrapHttpContainmentPost, '/beats/upload', [multer, handler]),
    [containment.preUpload, multer, containment.postUpload, handler]);
});
