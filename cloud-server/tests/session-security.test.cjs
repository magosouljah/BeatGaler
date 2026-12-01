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
const { createJsonSessionPort } = require('../identity-sessions-json');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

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
  const jsonSessions = (dataDir, getCapabilityStore) => createSessionAuthority(
    createJsonSessionPort({ dataDir, now: () => now, getCapabilityStore }));
  const runtime = createSessionSecurityRuntime({
    dataDir: dir,
    now: () => now,
    randomBytes: size => Buffer.alloc(size, 7),
    sessions: jsonSessions(dir, () => ({
      async revokeAuthSession(input) { revokedCapabilities.push(input); return 1; },
    })),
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
    await runtime.requestMiddleware(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'CSRF_REQUIRED');

    req.headers['x-beatgaler-csrf'] = csrf;
    const res2 = makeRes();
    await runtime.requestMiddleware(req, res2, () => { nextCalled = true; });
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

  for (const pathName of ['/auth/session', '/auth/oauth/poll']) {
    // Una credencial rotada tampoco llega al JSON de la Web: vuelve a su cookie HttpOnly. Desktop la recibe igual.
    const alias = `${ROTATED_TOKEN_PREFIX}fixture-alias`;
    const res = makeRes();
    runtime.decorateResponse(pathName, baseReq({ pathName, web: true }), res, () => {});
    res.json({ ok: true, token: alias, user: { id: 'usr_1' } });
    assert.equal(JSON.stringify(res.body).includes(alias), false, pathName);
    assert.ok(res.getHeader('Set-Cookie').some(value => value.startsWith(cookieHeader(SESSION_COOKIE, alias))), pathName);

    const desktop = makeRes();
    runtime.decorateResponse(pathName, baseReq({ pathName }), desktop, () => {});
    desktop.json({ ok: true, token: alias, user: { id: 'usr_1' } });
    assert.equal(desktop.body.token, alias);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'session-security-state.json'), 'utf8'));
    assert.equal(Object.hasOwn(saved.session_meta, sha256(alias)), false, 'un alias no es una sesión');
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
    await runtime.requestMiddleware(req, res, () => {});
    await runtime.listSessions(req, res);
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
    await runtime.requestMiddleware(req, res, () => {});
    await runtime.revokeOne(req, res);
    assert.equal(res.body.current_revoked, true);
    assert.deepEqual(revokedCapabilities.at(-1), { authSessionHash: hashTwo, reason: 'session_revoke_one' });

    const blocked = baseReq({ token: tokenTwo, pathName: '/auth/account' });
    const blockedRes = makeRes();
    let nextCalled = false;
    await runtime.requestMiddleware(blocked, blockedRes, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(blockedRes.statusCode, 401);
    assert.equal(blockedRes.body.code, 'SESSION_INVALID');
  }

  {
    const req = baseReq({ token: tokenOne, pathName: '/auth/password/change', body: { beatgalerUserId: 'desktop-a' } });
    const res = makeRes();
    await runtime.requestMiddleware(req, res, () => {});
    runtime.decorateResponse('/auth/password/change', req, res, () => {});
    res.json({ ok: true });
    assert.equal(res.body.session_rotated, true);
    assert.ok(res.body.token.startsWith(ROTATED_TOKEN_PREFIX));
    const rotated = res.body.token;

    const oldReq = baseReq({ token: tokenOne, pathName: '/auth/account' });
    const oldRes = makeRes();
    let oldNext = false;
    await runtime.requestMiddleware(oldReq, oldRes, () => { oldNext = true; });
    assert.equal(oldNext, false);
    assert.equal(oldRes.body.code, 'SESSION_ROTATED');

    const newReq = baseReq({ token: rotated, pathName: '/auth/account' });
    const newRes = makeRes();
    let newNext = false;
    await runtime.requestMiddleware(newReq, newRes, () => { newNext = true; });
    assert.equal(newNext, true);
    assert.equal(newReq.headers.authorization, `Bearer ${tokenOne}`);

    const restarted = createSessionSecurityRuntime({ dataDir: dir, now: () => now });
    const restartAliasReq = baseReq({ token: rotated, pathName: '/auth/account' });
    const restartAliasRes = makeRes();
    let restartNext = false;
    await restarted.requestMiddleware(restartAliasReq, restartAliasRes, () => { restartNext = true; });
    assert.equal(restartNext, false);
    assert.equal(restartAliasRes.body.code, 'SESSION_ROTATION_EXPIRED');

    const restartOldReq = baseReq({ token: tokenOne, pathName: '/auth/account' });
    const restartOldRes = makeRes();
    await restarted.requestMiddleware(restartOldReq, restartOldRes, () => { restartNext = true; });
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
      sessions: jsonSessions(freshDir, () => ({ async revokeAuthSession(input) { revoked.push(input); } })),
    });
    const req = baseReq({ token: tokenOne, pathName: '/auth/sessions/revoke-all' });
    const res = makeRes();
    await allRuntime.requestMiddleware(req, res, () => {});
    await allRuntime.revokeAll(req, res);
    assert.equal(res.body.revoked_count, 2);
    assert.deepEqual(new Set(revoked.map(item => item.authSessionHash)), new Set([hashOne, hashTwo]));
    fs.rmSync(freshDir, { recursive: true, force: true });
  }

  // Autoridad compartida (puerto en memoria con la interfaz del de PG): una consulta por petición, sin caché.
  {
    const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-session-security-pg-'));
    const row = hash => ({ session_key_hash: hash, user_id: 'usr_1', created_at: new Date(), expires_at: new Date(Date.now() + 60_000) });
    const port = createMemorySessionPort();
    port.rows.set(hashOne, row(hashOne));
    port.rows.set(hashTwo, row(hashTwo));
    const tokenListed = 'core-session-listed';
    port.rows.set(sha256(tokenListed), row(sha256(tokenListed)));
    const stateFile = path.join(pgDir, 'session-security-state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, revoked_session_hashes: [sha256(tokenListed)] }));
    const sessions = createSessionAuthority(port);
    const shared = createSessionSecurityRuntime({ dataDir: pgDir, sessions });
    const send = async (options, runtimeUnderTest = shared) => {
      const req = baseReq(options);
      const res = makeRes();
      const before = port.count('resolve');
      let accepted = false;
      await runtimeUnderTest.requestMiddleware(req, res, () => { accepted = true; });
      return { req, res, accepted, queries: port.count('resolve') - before };
    };
    const web = { cookie: cookieHeader(SESSION_COOKIE, tokenOne), web: true };

    // Dos peticiones, dos consultas. Una revocación de otro proceso se aplica en la siguiente.
    for (let i = 1; i <= 2; i += 1) {
      const result = await send({ token: tokenOne });
      assert.deepEqual([result.accepted, result.queries, result.req.beatgalerSessionSecurity.userId], [true, 1, 'usr_1']);
    }
    port.rows.delete(hashOne);
    const revoked = await send({ ...web, pathName: '/catalog/v1/beats', method: 'GET' });
    assert.deepEqual([revoked.accepted, revoked.queries, revoked.res.statusCode, revoked.res.body.code], [false, 1, 401, 'SESSION_INVALID']);
    assert.equal(revoked.res.getHeader('Set-Cookie').length, 2, 'una sesión no vigente borra las cookies');
    assert.equal(revoked.req.beatgalerSessionSecurity, null, 'la ausencia también se comparte');
    port.rows.set(hashOne, row(hashOne));

    assert.equal((await send({ token: tokenOne })).accepted, true, 'una respuesta anterior no puede reutilizarse');
    // Con la autoridad caída: 503 sin autorizar ni borrar cookies, también para credenciales que ya rechazarían CSRF, una lista o el alias.
    port.before.resolve = async () => { throw new Error('pg down'); };
    for (const options of [web, { token: tokenOne }, { token: tokenListed }, { ...web, method: 'GET', pathName: '/plans/catalog' },
      { cookie: cookieHeader(SESSION_COOKIE, `${ROTATED_TOKEN_PREFIX}unknown`), web: true }, { token: tokenOne, pathName: '/auth/login' }]) {
      const down = await send(options);
      assert.deepEqual([down.accepted, down.queries, down.res.statusCode, down.res.body.code],
        [false, 1, 503, 'SESSION_AUTHORITY_UNAVAILABLE'], JSON.stringify(options));
      assert.equal(down.res.getHeader('Set-Cookie'), undefined);
      assert.equal(down.req.beatgalerSessionSecurity, null);
    }
    // No consultan sesiones: sin credencial, con una cookie incidental en el login, la entrega firmada de Polar ni el centinela del navegador.
    for (const [options, accepted] of [
      [{ method: 'GET', pathName: '/plans/catalog' }, true], [{ ...web, pathName: '/auth/login' }, true],
      [{ ...web, pathName: '/webhooks/polar' }, true], [{ token: tokenOne, pathName: '/webhooks/polar' }, true],
      [{ token: 'browser-cookie-session', web: true }, false],
    ]) {
      const result = await send(options);
      assert.deepEqual([result.accepted, result.queries, result.req.beatgalerSessionSecurity], [accepted, 0, null], JSON.stringify(options));
      if (!accepted) assert.equal(result.res.body.code, 'SESSION_INVALID');
    }
    delete port.before.resolve;

    // La lista revocada rechaza aunque la autoridad conserve la fila. También si se añade durante la consulta.
    assert.equal((await send({ token: tokenListed })).res.body.code, 'SESSION_INVALID');
    const tokenRacing = 'core-session-racing';
    port.rows.set(sha256(tokenRacing), row(sha256(tokenRacing)));
    const admitted = await send({ token: tokenRacing, pathName: '/auth/logout' });
    assert.equal(admitted.accepted, true);
    port.before.resolve = async () => {
      const logout = makeRes();
      shared.decorateResponse('/auth/logout', admitted.req, logout, () => {});
      logout.json({ ok: true });
    };
    assert.equal((await send({ token: tokenRacing })).res.body.code, 'SESSION_INVALID');
    delete port.before.resolve;
    port.rows.delete(sha256(tokenListed));
    port.rows.delete(sha256(tokenRacing));

    // Rotación heredada: el token interno queda rechazado y el alias solo vale si la autoridad conserva la fila.
    const change = await send({ token: tokenOne, pathName: '/auth/password/change' });
    const changed = makeRes();
    shared.decorateResponse('/auth/password/change', change.req, changed, () => {});
    changed.json({ ok: true });
    const alias = changed.body.token;
    assert.equal((await send({ token: tokenOne })).res.body.code, 'SESSION_ROTATED');
    const aliased = await send({ token: alias });
    assert.deepEqual([aliased.accepted, aliased.queries, aliased.req.beatgalerSessionSecurity.innerHash], [true, 1, hashOne]);
    port.rows.delete(hashOne);
    assert.equal((await send({ token: alias })).res.body.code, 'SESSION_INVALID');
    port.rows.set(hashOne, row(hashOne));
    const restarted = createSessionSecurityRuntime({ dataDir: pgDir, sessions: createSessionAuthority(port) });
    assert.equal((await send({ token: alias }, restarted)).res.body.code, 'SESSION_ROTATION_EXPIRED');
    assert.equal((await send({ token: tokenOne }, restarted)).res.body.code, 'SESSION_ROTATED');

    // El listado y la revocación global incluyen sesiones de otro proceso. Si fallan, no cambian nada ni borran cookies.
    const { req } = await send({ cookie: `${cookieHeader(SESSION_COOKIE, tokenTwo)}; ${cookieHeader(CSRF_COOKIE, 'csrf')}`,
      csrf: 'csrf', web: true, pathName: '/auth/sessions/revoke-all' });
    const listed = makeRes();
    await shared.listSessions(req, listed);
    assert.equal(listed.body.sessions.length, 2, 'sessions from another process are listed');
    const listsBefore = fs.readFileSync(stateFile, 'utf8');
    for (const operation of ['list', 'revoke', 'revokeAll']) {
      port.before[operation] = async () => { throw Object.assign(new Error(), { code: 'IDENTITY_COMMIT_INDETERMINATE' }); };
      const failed = makeRes();
      req.body = { session_id: shared.publicSessionId(hashTwo) };
      if (operation === 'revoke') await shared.revokeOne(req, failed);
      else await shared.revokeAll(req, failed);
      assert.deepEqual([failed.statusCode, failed.body.code], [503, 'SESSION_AUTHORITY_UNAVAILABLE'], operation);
      assert.equal(failed.getHeader('Set-Cookie'), undefined);
      delete port.before[operation];
    }
    assert.equal(fs.readFileSync(stateFile, 'utf8'), listsBefore);
    const missing = makeRes();
    req.body = { session_id: 'ses_missing' };
    await shared.revokeOne(req, missing);
    assert.deepEqual([missing.statusCode, missing.body.code], [404, 'SESSION_NOT_FOUND']);
    assert.equal(port.rows.size, 2);
    const res = makeRes();
    await shared.revokeAll(req, res);
    assert.equal(res.body.revoked_count, 2);
    assert.equal(res.getHeader('Set-Cookie').length, 2);
    assert.equal(port.rows.size, 0);
    fs.rmSync(pgDir, { recursive: true, force: true });
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('session-security: PASS');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
