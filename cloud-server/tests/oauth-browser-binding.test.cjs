'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');
const { oauthCookie } = require('./helpers/web-client.cjs');

test('el navegador que inicia OAuth conserva el flujo frente a vueltas y recogidas ajenas', async () => {
  await withCloud(async (_app, send) => {
    const start = await send('POST', '/auth/oauth/start', {
      rawWeb: true, headers: { 'x-beatgaler-client': 'web', host: 'web.example.test' },
      body: { provider: 'google', beatgalerUserId: 'browser-installation' },
    });
    assert.equal(start.status, 200, start.data);
    const { authorization_url: url, flow_id: flowId } = JSON.parse(start.data);
    const state = new URL(url).searchParams.get('state');
    const callback = '/auth/oauth/google/callback?state=' + state + '&error=access_denied&error_description=cancelado';
    const cookie = oauthCookie(start.headers['set-cookie']);
    assert.ok(cookie);
    assert.match(start.headers['set-cookie'].join(';'), /HttpOnly; Secure; SameSite=Lax/);
    const redirect = await send('GET', callback, { rawWeb: true, headers: { host: 'api.example.test' } });
    assert.equal(redirect.status, 303);
    assert.equal(new URL(redirect.headers.location).origin, 'https://web.example.test');
    const returnPath = callback + '&beatgaler_return=1';
    const foreign = await send('GET', returnPath, { rawWeb: true });
    assert.equal(foreign.status, 400);
    assert.doesNotMatch(foreign.data, /cancelado/);
    const browser = await send('GET', returnPath, { rawWeb: true, headers: { cookie } });
    assert.equal(browser.status, 400);
    assert.match(browser.data, /cancelado/);
    const poll = (headers = {}) => send('POST', '/auth/oauth/poll', { rawWeb: true, headers, body: { flowId } });
    assert.doesNotMatch((await poll()).data, /cancelado/);
    assert.match((await poll({ cookie })).data, /cancelado/);
  }, {
    prepare() {
      Object.assign(process.env, {
        GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret',
        BEATGALER_OAUTH_PUBLIC_BASE: 'https://api.example.test',
        BEATGALER_ALLOWED_ORIGINS: 'https://web.example.test',
      });
    },
  });
});
