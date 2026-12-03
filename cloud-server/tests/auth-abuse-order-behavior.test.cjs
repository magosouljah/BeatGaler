'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');
const { createMemoryQuotaStore } = require('./helpers/identity-memory-authority.cjs');

test('durable denial precedes memory and never spends the login target quota', async () => {
  const quotas = createMemoryQuotaStore();
  await withCloud(async (_app, send) => {
    const login = () => send('POST', '/auth/login', { body: 'invalid JSON shape' });
    quotas.deny.add('/auth/login:ip');
    const blocked = await login();
    assert.equal(blocked.status, 429);
    assert.equal(JSON.parse(blocked.data).code, 'AUTH_RATE_LIMITED');
    assert.equal(blocked.headers['retry-after'], '3');
    assert.deepEqual(quotas.calls, ['/auth/login:ip']);
    quotas.deny.clear();
    assert.equal((await login()).status, 400, 'the durable denial did not spend the sole memory IP attempt');
    assert.equal((await login()).status, 429);
    assert.deepEqual(quotas.calls, Array(3).fill('/auth/login:ip'));
  }, {
    quotaStore: quotas, warmup: false,
    prepare() { process.env.BEATGALER_AUTH_RATE_IP_MAX = '1'; },
  });
});
