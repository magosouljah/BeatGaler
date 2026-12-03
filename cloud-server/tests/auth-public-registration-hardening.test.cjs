'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud, account } = require('./helpers/composition-cloud.cjs');

test('a closed public registration gate blocks the write and preserves existing account access', async () => {
  const writes = [];
  await withCloud(async (_app, send) => {
    const registration = await send('POST', '/auth/register', { body: {
      email: 'new@example.test', username: 'new_user', password: 'test-password',
      beatgalerUserId: 'new-installation',
    } });
    assert.equal(registration.status, 503, registration.data);
    assert.equal(JSON.parse(registration.data).code, 'PUBLIC_REGISTRATION_CLOSED');
    assert.equal(registration.headers['set-cookie'], undefined);
    assert.deepEqual(writes, []);
    const login = await send('POST', '/auth/login', { body: {
      email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId,
    } });
    assert.equal(login.status, 200, login.data);
    assert.equal(JSON.parse(login.data).user.id, account.id);
  }, {
    prepare() { process.env.BEATGALER_PUBLIC_REGISTRATION = '0'; },
    accountOverrides: { async register(input) { writes.push(input); } },
  });
});
