'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('Web sign-in sets secure cookies, CSRF protects a live session, and logout clears both cookies', async () => {
  const web = { 'x-beatgaler-client': 'web' };
  await withCloud(async (_app, send) => {
    const post = (route, headers, body = {}) => send('POST', route, { rawWeb: true, headers, body });
    const login = await post('/auth/login', web, {
      email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId,
    });
    assert.equal(login.status, 200, login.data);
    const issued = JSON.parse(login.data);
    assert.equal(issued.token, undefined);
    assert.match(issued.csrf_token, /^[A-Za-z0-9_-]+$/);
    assert.equal(login.headers['cache-control'], 'no-store');
    assert.equal(login.headers['x-content-type-options'], 'nosniff');
    const [sessionCookie, csrfCookie] = login.headers['set-cookie'];
    assert.match(sessionCookie, /^__Host-beatgaler_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict$/);
    assert.match(csrfCookie, /^__Host-beatgaler_csrf=[^;]+; Path=\/; Max-Age=\d+; Secure; SameSite=Strict$/);
    const cookie = [sessionCookie, csrfCookie].map(value => value.split(';', 1)[0]).join('; ');
    const missing = await post('/auth/logout', { ...web, cookie });
    assert.equal(missing.status, 403, missing.data);
    assert.equal(JSON.parse(missing.data).code, 'CSRF_REQUIRED');
    assert.equal(missing.headers['set-cookie'], undefined);
    const valid = { ...web, cookie, 'x-beatgaler-csrf': issued.csrf_token };
    assert.equal((await post('/auth/account', valid)).status, 200);
    const logout = await post('/auth/logout', valid);
    assert.equal(logout.status, 200, logout.data);
    assert.deepEqual(logout.headers['set-cookie'].map(v => v.split(';').slice(0, 3)), [
      ['__Host-beatgaler_session=', ' Path=/', ' Max-Age=0'],
      ['__Host-beatgaler_csrf=', ' Path=/', ' Max-Age=0'],
    ]);
    const replay = await post('/auth/account', valid);
    assert.equal(replay.status, 401, replay.data);
    assert.equal(JSON.parse(replay.data).code, 'SESSION_INVALID');
  });
});
