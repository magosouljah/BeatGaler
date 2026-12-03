'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const { createGuardContext, mountAccountRouteGuards, ROUTE_GUARD_TABLE } = require('../account-route-guards');
const { installLifecycleRequestGuard } = require('../account-lifecycle-request-guard');
const { installSessionSecurity, SESSION_COOKIE } = require('../session-security');
const { createSessionAuthority } = require('../session-authority');
const { sha256String } = require('../auth-helpers');
const { createMemoryFixture } = require('./helpers/identity-memory.cjs');

test('a bearer without resolution fails closed and an anonymous route remains reachable', async t => {
  const { port, call } = await application(t, { resolveSessions: false });
  assert.ok(port > 0);
  const rejected = await call('/transport/session/start', { authorization: 'Bearer unverified' });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).code, 'SESSION_INVALID');
  assert.equal((await call('/transport/session/start')).status, 200);
});

test('the shared authority resolves cookies and excludes a session revoked by another runtime', async t => {
  const { call, token, revoke, resolves } = await application(t, { resolveSessions: true });
  const cookie = SESSION_COOKIE + '=' + token;
  assert.equal((await call('/transport/session/start', { cookie })).status, 200);
  assert.equal(resolves(), 1);
  await revoke();
  const rejected = await call('/transport/session/start', { cookie });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).code, 'SESSION_INVALID');
  assert.match(rejected.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal(resolves(), 2);
  assert.equal((await call('/webhooks/polar', { authorization: 'Bearer incidental' }, 'POST')).status, 200);
  assert.equal(resolves(), 2);
});

async function application(t, { resolveSessions }) {
  const fixture = createMemoryFixture();
  const userId = fixture.seed.user({ username: 'guard#0001', email: 'guard@example.test' });
  const token = await fixture.port.sessions.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
  const sessionHash = sha256String(token);
  let calls = 0;
  const sessions = createSessionAuthority({ ...fixture.port.sessions, resolve(hash) {
    calls += 1;
    return fixture.port.sessions.resolve(hash);
  } });
  const ctx = createGuardContext();
  if (resolveSessions) installSessionSecurity(ctx, { express, sessions });
  installLifecycleRequestGuard(ctx);
  const app = express();
  mountAccountRouteGuards(app, ROUTE_GUARD_TABLE.filter(item => item.method === 'use'), ctx);
  app.use((_req, _res, next) => next());
  app.get('/transport/session/start', (_req, res) => res.json({ reached: true }));
  app.post('/webhooks/polar', (_req, res) => res.json({ reached: true }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port, token, resolves: () => calls,
    revoke: () => fixture.reopen().sessions.revoke({ actor: { userId, sessionHash }, target: sessionHash }),
    call: (path, headers = {}, method = 'GET') => fetch('http://127.0.0.1:' + port + path,
      { headers, method, signal: AbortSignal.timeout(5000) }),
  };
}
