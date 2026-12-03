'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');
const { oauthCookie } = require('./helpers/web-client.cjs');

test('OAuth returns only to the origin of the per-flow Web cookie', async () => {
  const web = { 'x-beatgaler-client': 'web', host: 'web.example.test' };
  await withCloud(async (_app, send) => {
    const start = await send('POST', '/auth/oauth/start', { rawWeb: true, headers: web,
      body: { provider: 'google', beatgalerUserId: 'browser-installation' } });
    assert.equal(start.status, 200, start.data);
    const { authorization_url: url, flow_id: flowId } = JSON.parse(start.data);
    const authorization = new URL(url);
    assert.equal(new URL(authorization.searchParams.get('redirect_uri')).origin, 'https://web.example.test');
    const callback = '/auth/oauth/google/callback?state=' + authorization.searchParams.get('state') + '&error=access_denied&error_description=private-provider-detail';
    const cookie = oauthCookie(start.headers['set-cookie']);
    assert.ok(cookie);
    assert.match(start.headers['set-cookie'].join(';'), /HttpOnly; Secure; SameSite=Lax/);
    for (const headers of [{ ...web, host: 'foreign.example.test', cookie }, { ...web, cookie: 'unrelated=1' }]) {
      const refused = await send('GET', callback, { rawWeb: true, headers });
      assert.equal(refused.status, 400, refused.data);
      assert.equal(refused.headers.location, undefined);
      assert.doesNotMatch(refused.data, /private-provider-detail/);
    }
    const foreign = await send('POST', '/auth/oauth/poll', { rawWeb: true, headers: { ...web, cookie: 'unrelated=1' },
      body: { flowId, beatgalerUserId: 'browser-installation' } });
    assert.deepEqual(JSON.parse(foreign.data), { ok: true, pending: true });
    const sameBrowser = await send('GET', callback, { rawWeb: true, headers: { ...web, cookie } });
    assert.equal(sameBrowser.status, 400, sameBrowser.data);
    assert.match(sameBrowser.data, /BeatGaler sign-in failed/);
    assert.doesNotMatch(sameBrowser.data, /private-provider-detail/);
  }, {
    prepare() {
      Object.assign(process.env, {
        GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret',
        BEATGALER_OAUTH_PUBLIC_BASE: 'https://web.example.test', BEATGALER_ALLOWED_ORIGINS: 'https://web.example.test',
      });
    },
  });
});
