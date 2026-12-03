'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

test('a pending signup receives only a continuation cookie and no account or session', async () => {
  const attempts = [];
  const email = 'newbie@example.test';
  const body = { email, username: 'newbie', password: 'Sup3r-secret-pass!1', beatgalerUserId: 'register-installation' };
  const sendRegister = (send, headers) => send('POST', '/auth/register', { rawWeb: true, headers, body });
  await withCloud(async (_app, send, { authority: { port } }) => {
    const desktop = await sendRegister(send, {});
    assert.equal(desktop.status, 403);
    assert.equal(JSON.parse(desktop.data).code, 'WEB_CLIENT_REQUIRED');
    assert.equal(desktop.headers['set-cookie'], undefined);
    assert.equal(attempts.length, 0);

    const web = await sendRegister(send, { 'x-beatgaler-client': 'web' });
    assert.equal(web.status, 202, web.data);
    const result = JSON.parse(web.data);
    assert.equal(result.signup_id, 'sgn_fake');
    for (const key of ['token', 'csrf_token', 'user', 'account_created']) assert.equal(result[key], undefined, key);
    assert.match(web.headers['set-cookie'][0], /^__Host-beatgaler_signup=sgn_fake\.fake-continuation;/);
    assert.equal(web.headers['set-cookie'].length, 1);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].email, email);
    assert.equal(attempts[0].usernameBase, 'newbie');
    assert.equal(attempts[0].installationId, 'register-installation');
    assert.equal(await port.accounts.loginCandidate(email), null);
  }, {
    accountOverrides: {
      async register(input) {
        attempts.push(input);
        return { created: true, signup_id: 'sgn_fake', continuation: 'fake-continuation',
          status: 'PENDING', expires_at: Date.now() + 60_000, challenge_expires_at: Date.now() + 60_000 };
      },
    },
  });
});
