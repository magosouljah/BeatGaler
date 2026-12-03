import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { withCloud } = require('./helpers/composition-cloud.cjs');

test('polling without mailbox proof never activates, and a signup continuation travels only by cookie', async () => {
  const calls = [];
  const signupId = 'signup-fixture';
  const secret = 'continuation-fixture';
  const web = { 'x-beatgaler-client': 'web' };
  await withCloud(async (_app, send) => {
    const response = await send('POST', '/auth/register', { rawWeb: true, headers: web, body: {
      email: 'pending@example.test', username: 'pending', password: 'password-fixture', beatgalerUserId: 'pending-installation',
    } });
    assert.equal(response.status, 202, response.data);
    assert.equal(JSON.parse(response.data).signup_id, signupId);
    assert.doesNotMatch(response.data, /continuation-fixture|continuation_secret/);
    const [cookie] = response.headers['set-cookie'];
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
    const checked = await send('POST', '/auth/signup/status', { rawWeb: true,
      headers: { ...web, cookie: cookie.split(';', 1)[0] }, body: {} });
    assert.equal(checked.status, 200, checked.data);
    assert.equal(JSON.parse(checked.data).status, 'CODE_SENT');
    assert.deepEqual(calls, [['status', { signupId, continuation: secret, challenge: undefined, mailAllowed: false }]]);
    const missing = await send('POST', '/auth/signup/status', { rawWeb: true, headers: web,
      body: { signup_id: signupId, continuation_secret: secret } });
    assert.equal(missing.status, 400);
    assert.equal(JSON.parse(missing.data).code, 'SIGNUP_CONTINUATION_INVALID');
    assert.equal(calls.length, 1);
  }, {
    accountOverrides: {
      async register() { return { created: true, signup_id: signupId, continuation: secret, status: 'CODE_SENT' }; },
      async signupStatus(input) { calls.push(['status', input]); return { status: 'CODE_SENT', verified: false }; },
      async claimSignup() { assert.fail('activation requires mailbox proof'); },
    },
  });
});
