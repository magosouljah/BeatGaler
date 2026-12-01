'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createSessionSecurityRuntime,
  SESSION_COOKIE,
  CSRF_COOKIE,
  ROTATED_TOKEN_PREFIX,
} = require('../session-security');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function makeRes() {
  const headers = new Map();
  return {
    statusCode: 200,
    body: null,
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); return this; },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    headers,
  };
}

function cookieHeader(name, value) {
  return `${name}=${encodeURIComponent(value)}`;
}

function baseReq({ token = '', cookie = '', csrf = '', pathName = '/auth/account', method = 'POST', web = false, body = {} } = {}) {
  const headers = { host: 'cloud.example.test' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  if (csrf) headers['x-beatgaler-csrf'] = csrf;
  if (web) {
    headers['x-beatgaler-client'] = 'web';
    headers.origin = 'https://app.example.test';
  }
  return { method, path: pathName, url: pathName, headers, body };
}

function writeAccounts(dir, sessions) {
  fs.writeFileSync(path.join(dir, 'accounts-data.json'), JSON.stringify({ users: [{ id: 'usr_1', username: 'one#0001' }], sessions }, null, 2));
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-session-security-'));
  const now = 1_800_000_000_000;
  const tokenOne = 'core-session-one';
  const tokenTwo = 'core-session-two';
  const hashOne = sha256(tokenOne);
  const hashTwo = sha256(tokenTwo);
  writeAccounts(dir, {
    [hashOne]: { userId: 'usr_1', createdAt: now - 10_000, expiresAt: now + 100_000 },
    [hashTwo]: { userId: 'usr_1', createdAt: now - 5_000, expiresAt: now + 100_000 },
  });

  const revokedCapabilities = [];
  const runtime = createSessionSecurityRuntime({
    dataDir: dir,
    now: () => now,
    randomBytes: size => Buffer.alloc(size, 7),
    getCapabilityStore: () => ({
      async revokeAuthSession(input) { revokedCapabilities.push(input); return 1; },
    }),
  });

  {
    const csrf = 'csrf-token';
    const req = baseReq({
      cookie: `${cookieHeader(SESSION_COOKIE, tokenOne)}; ${cookieHeader(CSRF_COOKIE, csrf)}`,
      pathName: '/auth/account',
      web: true,
    });
    const res = makeRes();
    let nextCalled = false;
    runtime.requestMiddleware(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'CSRF_REQUIRED');

    req.headers['x-beatgaler-csrf'] = csrf;
    const res2 = makeRes();
    runtime.requestMiddleware(req, res2, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.headers.authorization, `Bearer ${tokenOne}`);
  }

  {
    const req = baseReq({ pathName: '/auth/login', web: true, body: { beatgalerUserId: 'web-installation' } });
    const res = makeRes();
    runtime.decorateResponse('/auth/login', req, res, () => {});
    res.json({ ok: true, token: tokenOne, user: { id: 'usr_1' } });
    assert.equal(res.body.token, undefined);
    assert.equal(res.body.session_transport, 'cookie');
    assert.ok(res.body.csrf_token);
    const cookies = res.getHeader('Set-Cookie');
    assert.ok(Array.isArray(cookies));
    const session = cookies.find(value => value.startsWith(`${SESSION_COOKIE}=`));
    const csrf = cookies.find(value => value.startsWith(`${CSRF_COOKIE}=`));
    assert.match(session, /HttpOnly/);
    assert.match(session, /Secure/);
    assert.match(session, /SameSite=None/);
    assert.match(csrf, /Secure/);
  }

  {
    const req = baseReq({ pathName: '/auth/signup/verify', web: true });
    const res = makeRes();
    runtime.decorateResponse('/auth/signup/verify', req, res, () => {});
    res.json({ ok: true, token: tokenOne, user: { id: 'usr_1' } });
    assert.equal(res.body.token, undefined);
    assert.equal(res.body.session_transport, 'cookie');
  }

  for (const pathName of ['/auth/signup/verify', '/auth/signup/status']) {
    // X125: la activación devuelve la cuenta en la raíz y dentro de `account`, con el token en ambos sitios.
    const activation = () => {
      const account = { ok: true, token: tokenOne, user: { id: 'usr_1' }, plan: { id: 'free' } };
      return { ok: true, signup_pending: false, status: 'ACTIVE', account, ...account };
    };
    const payload = activation();
    const res = makeRes();
    runtime.decorateResponse(pathName, baseReq({ pathName, web: true }), res, () => {});
    res.json(payload);
    assert.equal(JSON.stringify(res.body).includes(tokenOne), false, `X125: ${pathName} entrega el token a JavaScript`);
    assert.deepEqual(res.body.account, { ok: true, user: { id: 'usr_1' }, plan: { id: 'free' } });
    assert.ok(res.getHeader('Set-Cookie').some(value => value.startsWith(`${SESSION_COOKIE}=`)));
    assert.deepEqual(payload, activation(), 'no se modifica el objeto del llamador');

    const desktop = makeRes();
    runtime.decorateResponse(pathName, baseReq({ pathName }), desktop, () => {});
    desktop.json(activation());
    assert.deepEqual(desktop.body, activation());
  }

  {
    const emailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-email-confirm-cookie-'));
    writeAccounts(emailDir, { [hashOne]: { userId: 'usr_1', createdAt: now - 10_000, expiresAt: now + 100_000 } });
    const emailRuntime = createSessionSecurityRuntime({ dataDir: emailDir, now: () => now });
    const req = baseReq({ pathName: '/auth/email/change/confirm', web: true });
    req.beatgalerSessionSecurity = { ok: true, innerHash: hashOne, presentedHash: hashOne };
    const res = makeRes();
    emailRuntime.decorateResponse('/auth/email/change/confirm', req, res, () => {});
    res.json({ ok: true, sessions_revoked: true });
    const cookies = res.getHeader('Set-Cookie');
    assert.equal(cookies.filter(value => value.includes('Max-Age=0')).length, 2);
    fs.rmSync(emailDir, { recursive: true, force: true });
  }

  {
    const req = baseReq({ token: tokenOne, pathName: '/auth/sessions', body: { beatgalerUserId: 'desktop-a' } });
    const res = makeRes();
    runtime.requestMiddleware(req, res, () => {});
    runtime.listSessions(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sessions.length, 2);
    assert.equal(res.body.sessions.filter(item => item.current).length, 1);
    assert.ok(res.body.sessions.every(item => /^ses_[0-9a-f]{24}$/.test(item.id)));
    assert.equal(JSON.stringify(res.body).includes(tokenOne), false);
    assert.equal(JSON.stringify(res.body).includes(hashOne), false);
  }

  {
    const req = baseReq({ token: tokenTwo, pathName: '/auth/sessions/revoke', body: { session_id: runtime.publicSessionId(hashTwo) } });
    const res = makeRes();
    runtime.requestMiddleware(req, res, () => {});
    await runtime.revokeOne(req, res);
    assert.equal(res.body.current_revoked, true);
    assert.deepEqual(revokedCapabilities.at(-1), { authSessionHash: hashTwo, reason: 'session_revoke_one' });

    const blocked = baseReq({ token: tokenTwo, pathName: '/auth/account' });
    const blockedRes = makeRes();
    let nextCalled = false;
    runtime.requestMiddleware(blocked, blockedRes, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(blockedRes.statusCode, 401);
    assert.equal(blockedRes.body.code, 'SESSION_REVOKED');
  }

  {
    const req = baseReq({ token: tokenOne, pathName: '/auth/password/change', body: { beatgalerUserId: 'desktop-a' } });
    const res = makeRes();
    runtime.requestMiddleware(req, res, () => {});
    runtime.decorateResponse('/auth/password/change', req, res, () => {});
    res.json({ ok: true });
    assert.equal(res.body.session_rotated, true);
    assert.ok(res.body.token.startsWith(ROTATED_TOKEN_PREFIX));
    const rotated = res.body.token;

    const oldReq = baseReq({ token: tokenOne, pathName: '/auth/account' });
    const oldRes = makeRes();
    let oldNext = false;
    runtime.requestMiddleware(oldReq, oldRes, () => { oldNext = true; });
    assert.equal(oldNext, false);
    assert.equal(oldRes.body.code, 'SESSION_ROTATED');

    const newReq = baseReq({ token: rotated, pathName: '/auth/account' });
    const newRes = makeRes();
    let newNext = false;
    runtime.requestMiddleware(newReq, newRes, () => { newNext = true; });
    assert.equal(newNext, true);
    assert.equal(newReq.headers.authorization, `Bearer ${tokenOne}`);

    const restarted = createSessionSecurityRuntime({ dataDir: dir, now: () => now, getCapabilityStore: () => ({ revokeAuthSession: async () => 0 }) });
    const restartAliasReq = baseReq({ token: rotated, pathName: '/auth/account' });
    const restartAliasRes = makeRes();
    let restartNext = false;
    restarted.requestMiddleware(restartAliasReq, restartAliasRes, () => { restartNext = true; });
    assert.equal(restartNext, false);
    assert.equal(restartAliasRes.body.code, 'SESSION_ROTATION_EXPIRED');

    const restartOldReq = baseReq({ token: tokenOne, pathName: '/auth/account' });
    const restartOldRes = makeRes();
    restarted.requestMiddleware(restartOldReq, restartOldRes, () => { restartNext = true; });
    assert.equal(restartOldRes.body.code, 'SESSION_ROTATED');
  }

  {
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-session-security-all-'));
    writeAccounts(freshDir, {
      [hashOne]: { userId: 'usr_1', createdAt: now - 10_000, expiresAt: now + 100_000 },
      [hashTwo]: { userId: 'usr_1', createdAt: now - 5_000, expiresAt: now + 100_000 },
    });
    const revoked = [];
    const allRuntime = createSessionSecurityRuntime({
      dataDir: freshDir,
      now: () => now,
      getCapabilityStore: () => ({ async revokeAuthSession(input) { revoked.push(input); } }),
    });
    const req = baseReq({ token: tokenOne, pathName: '/auth/sessions/revoke-all' });
    const res = makeRes();
    allRuntime.requestMiddleware(req, res, () => {});
    await allRuntime.revokeAll(req, res);
    assert.equal(res.body.revoked_count, 2);
    assert.deepEqual(new Set(revoked.map(item => item.authSessionHash)), new Set([hashOne, hashTwo]));
    fs.rmSync(freshDir, { recursive: true, force: true });
  }

  {
    const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-session-security-pg-'));
    writeAccounts(pgDir, { [hashOne]: { userId: 'usr_1', createdAt: now - 10_000, expiresAt: now + 100_000 } });
    let live = true;
    const pgRuntime = createSessionSecurityRuntime({
      dataDir: pgDir,
      now: () => now,
      pool: { async query(sql, params) {
        assert.match(sql, /FROM auth_sessions/);
        assert.deepEqual(params, [hashOne, 'usr_1']);
        return { rows: live ? [{ '?column?': 1 }] : [] };
      } },
    });
    const request = () => new Promise(resolve => {
      const res = makeRes();
      pgRuntime.requestMiddleware(baseReq({ token: tokenOne }), res, () => resolve({ accepted: true, res }));
      setImmediate(() => { if (res.body) resolve({ accepted: false, res }); });
    });
    assert.equal((await request()).accepted, true);
    live = false;
    const revoked = await request();
    assert.equal(revoked.accepted, false);
    assert.equal(revoked.res.body.code, 'SESSION_REVOKED');
    fs.rmSync(pgDir, { recursive: true, force: true });
  }

  {
    const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-session-security-shared-'));
    writeAccounts(pgDir, { [hashOne]: { userId: 'usr_1', createdAt: now - 10_000, expiresAt: now + 100_000 } });
    const durable = new Set([hashOne, hashTwo]);
    const revoked = [];
    const shared = createSessionSecurityRuntime({
      dataDir: pgDir,
      now: () => now,
      pool: { async query(sql, params) {
        if (sql.startsWith('SELECT 1 FROM auth_sessions')) return { rows: durable.has(params[0]) ? [{}] : [] };
        if (sql.startsWith('SELECT session_key_hash,created_at,expires_at FROM auth_sessions')) {
          return { rows: [...durable].map(session_key_hash => ({ session_key_hash, created_at: new Date(now - 1_000), expires_at: new Date(now + 100_000) })) };
        }
        if (sql.startsWith('DELETE FROM auth_sessions WHERE user_id=$1')) { durable.clear(); return { rows: [] }; }
        throw new Error(`Unexpected session SQL: ${sql}`);
      } },
      getCapabilityStore: () => ({ async revokeAuthSession(input) { revoked.push(input.authSessionHash); } }),
    });
    const req = baseReq({ token: tokenOne, pathName: '/auth/sessions/revoke-all' });
    const res = makeRes();
    await new Promise(resolve => shared.requestMiddleware(req, res, resolve));
    const listed = makeRes();
    shared.listSessions(req, listed);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(listed.body.sessions.length, 2, 'sessions from another process are listed');
    await shared.revokeAll(req, res);
    assert.equal(res.body.revoked_count, 2);
    assert.deepEqual(new Set(revoked), new Set([hashOne, hashTwo]));
    assert.equal(durable.size, 0);
    fs.rmSync(pgDir, { recursive: true, force: true });
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('session-security: PASS');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
