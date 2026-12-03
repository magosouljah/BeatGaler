'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { stableUserId, usernameSeed } = require('../signup-activation-coordinator');
const { storageAccountMarker, storageGroupTitle, storageGroupMatchesAccount } = require('../master-storage');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');

test('a signup marker identifies only its own account and username seed is stable', () => {
  const first = stableUserId('signup-first');
  assert.equal(first, stableUserId('signup-first'));
  const second = stableUserId('signup-second');
  assert.notEqual(first, second);
  const tag = storageAccountMarker(first);
  const title = storageGroupTitle('p'.repeat(150), first);
  assert.ok(title.endsWith(tag));
  assert.ok(title.length <= 120);
  assert.equal(storageGroupMatchesAccount({ title }, first), true);
  assert.equal(storageGroupMatchesAccount({ title }, second), false);
  assert.ok(Number.isInteger(usernameSeed(first)) && usernameSeed(first) >= 0 && usernameSeed(first) < 10_000);
});

test('the composed login accepts email and does not resolve a username as a credential', async () => {
  await withCloud(async (_app, send) => {
    const login = email => send('POST', '/auth/login', { headers: { 'x-beatgaler-client': 'web' },
      body: { email, password: account.password, beatgalerUserId: account.beatgalerUserId } });
    const accepted = await login(account.email);
    assert.equal(accepted.status, 200, accepted.data);
    const rejected = await login(account.username);
    assert.equal(rejected.status, 400, rejected.data);
    assert.equal(JSON.parse(rejected.data).code, 'EMAIL_INVALID');
    assert.equal(rejected.headers['set-cookie'], undefined);
  });
});
