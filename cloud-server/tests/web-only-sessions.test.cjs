'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

test('login, restauración, cambio de clave y las cuatro rutas de alta exigen cabecera antes del parser', async () => {
  await withCloud(async (_app, send) => {
    for (const route of [
      '/auth/login', '/auth/session', '/auth/password/change', '/auth/register',
      '/auth/signup/verify', '/auth/signup/status', '/auth/signup/resend',
    ]) {
      const result = await send('POST', route, {
        rawWeb: true, headers: { 'content-type': 'application/json' }, body: 'JSON escalar',
      });
      assert.equal(result.status, 403, route);
      assert.deepEqual(JSON.parse(result.data), { code: 'WEB_CLIENT_REQUIRED', error: 'Use BeatGaler on the web.' });
      assert.equal(result.headers['set-cookie'], undefined);
    }
    const result = await send('POST', '/auth/oauth/start', {
      rawWeb: true, body: { provider: 'x', beatgalerUserId: 'fixture' },
    });
    assert.equal(JSON.parse(result.data).code, 'OAUTH_BROWSER_REQUIRED');
  });
});
