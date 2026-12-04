'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('el login Web exige cabecera y la continuación de alta exige una cookie Web antes del parser', async () => {
  await withCloud(async (_app, send, { authority: { port } }) => {
    const userId = account.id;
    const token = await port.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
    for (const route of [
      '/auth/login', '/auth/session', '/auth/password/change', '/auth/register',
      '/auth/signup/verify', '/auth/signup/status', '/auth/signup/resend',
    ]) {
      const result = await send('POST', route, {
        rawWeb: true, body: 'JSON escalar', headers: {
          'content-type': 'application/json',
          ...(['/auth/session', '/auth/password/change'].includes(route) && { authorization: `Bearer ${token}` }),
        },
      });
      const continuation = route.startsWith('/auth/signup/');
      assert.equal(result.status, continuation ? 400 : 403, route);
      assert.equal(JSON.parse(result.data).code, continuation ? 'SIGNUP_CONTINUATION_INVALID' : 'WEB_CLIENT_REQUIRED', route);
      assert.equal(result.headers['set-cookie'], undefined);
    }
    const result = await send('POST', '/auth/oauth/start', {
      rawWeb: true, body: { provider: 'x', beatgalerUserId: 'fixture' },
    });
    assert.equal(JSON.parse(result.data).code, 'OAUTH_BROWSER_REQUIRED');
  });
});
