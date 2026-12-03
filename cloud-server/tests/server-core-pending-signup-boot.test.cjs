'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

test('the composed Cloud advertises account auth and serves pending signup status', async () => {
  await withCloud(async (_app, send) => {
    const health = await send('GET', '/auth/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.data).account_auth, true);
    const status = await send('POST', '/auth/signup/status', { body: {} });
    assert.equal(status.status, 400, status.data);
    assert.equal(JSON.parse(status.data).code, 'SIGNUP_CONTINUATION_INVALID');
    assert.equal((await send('GET', '/auth/__bridge')).status, 404);
  });
});
