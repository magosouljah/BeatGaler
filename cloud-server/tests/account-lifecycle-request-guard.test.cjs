'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccountLifecycleRuntime } = require('../account-lifecycle');
const { createGuardContext, mountAccountRouteGuards, ROUTE_GUARD_TABLE } = require('../account-route-guards');
const { installLifecycleRequestGuard } = require('../account-lifecycle-request-guard');
const { installSessionSecurity, SESSION_COOKIE } = require('../session-security');
const { runD8RoResolutionsTests } = require('./d8-ro-resolutions.test.cjs');
const { resolveRequest } = require('./helpers/session-fixtures.cjs');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    setHeader() { return this; },
    getHeader() {},
    json(value) { this.body = value; return this; },
  };
}

function registerMiddleware(...handlers) {
  this.__stack.push(...handlers);
  return this;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-lifecycle-guard-'));
  const now = 1_800_000_000_000;
  const token = 'canonical-session';
  const hash = sha256(token);
  fs.writeFileSync(path.join(dir, 'accounts-data.json'), JSON.stringify({
    users: [{ id: 'usr_guard', username: 'guard#0001', email: 'guard@example.com' }],
    sessions: { [hash]: { userId: 'usr_guard', createdAt: now - 1, expiresAt: now + 100000 } },
  }));

  const runtime = createAccountLifecycleRuntime({ dataDir: dir, now: () => now });
  const application = { use: registerMiddleware };
  const ctx = createGuardContext();
  installLifecycleRequestGuard(ctx, runtime);
  const app = Object.create(application);
  mountAccountRouteGuards(app, ROUTE_GUARD_TABLE, ctx);
  app.__stack = [];
  app.use((_req, _res, next) => next());
  assert.equal(app.__stack.length, 2, 'guard must install before the first ordinary middleware');
  const guard = app.__stack[0];

  const signed = () => resolveRequest({ path: '/transport/session/start', headers: { authorization: `Bearer ${token}` } },
    { dataDir: dir, now: () => now });
  {
    let nextCalled = false;
    const res = response();
    guard(await signed(), res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(res.statusCode, 200);
  }

  {
    // Fallo cerrado: si el resolvedor no se ejecutó, un Bearer no acredita nada, ni siquiera uno vigente en el archivo.
    const res = response();
    guard({ headers: { authorization: `Bearer ${token}` } }, res, () => assert.fail('unresolved credential must not pass'));
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'SESSION_INVALID');
  }

  {
    // La entrega de Polar usa su firma: el resolvedor no consulta sesiones y esta guarda no la bloquea.
    const sessions = { rejectWhen() {}, resolve: () => assert.fail('Polar must not query sessions') };
    const req = await resolveRequest({ method: 'POST', path: '/webhooks/polar', headers: { authorization: 'Bearer incidental' } },
      { dataDir: dir, sessions });
    let nextCalled = false;
    guard(req, response(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  }

  runtime._test.revokedSessionHashes.add(hash);
  {
    let nextCalled = false;
    const res = response();
    guard(await signed(), res, () => { nextCalled = true; });
    assert.equal(nextCalled, false, 'revocation must cover non-/auth routes too');
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.code, 'SESSION_INVALID');
  }

  {
    let nextCalled = false;
    const res = response();
    guard({ path: '/auth/password/reset/request', headers: {} }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true, 'public requests without a bearer remain reachable');
  }

  {
    const ctx = createGuardContext();
    installSessionSecurity(ctx, { dataDir: dir, now: () => now });
    installLifecycleRequestGuard(ctx, runtime);
    const app = Object.create({ use: registerMiddleware });
    mountAccountRouteGuards(app, ROUTE_GUARD_TABLE, ctx);
    app.__stack = [];
    app.use((_req, _res, next) => next());
    app.use((_req, res) => res.json({ reached: true }));

    function requestWithCookie() {
      const req = {
        method: 'GET', path: '/transport/session/start',
        headers: { cookie: `${SESSION_COOKIE}=${token}`, 'x-beatgaler-client': 'web' },
      };
      const res = response();
      let index = 0;
      const next = () => app.__stack[index++](req, res, next);
      return Promise.resolve(next()).then(() => res);
    }

    runtime._test.revokedSessionHashes.delete(hash);
    assert.deepEqual((await requestWithCookie()).body, { reached: true });
    runtime._test.revokedSessionHashes.add(hash);
    const denied = await requestWithCookie();
    assert.equal(denied.statusCode, 401, 'lifecycle revocation must block a normalized cookie before the route');
    assert.equal(denied.body.code, 'SESSION_INVALID', 'the lifecycle guard must report the normalized cookie revocation');
  }

  fs.rmSync(dir, { recursive: true, force: true });
  await runD8RoResolutionsTests();
  console.log('account-lifecycle-request-guard: PASS');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
