'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { withCloud } = require('./helpers/composition-cloud.cjs');

test('a durable quota outage precedes account command execution and parser errors on the composed Cloud', async () => {
  const trace = [];
  await withCloud(async (_app, send, { quotas }) => {
    quotas.state.fault = true;
    const unavailable = await send('POST', '/auth/email/verification/confirm', { body: 'wrong shape' });
    assert.equal(unavailable.status, 503);
    assert.deepEqual(quotas.calls, ['/auth/email/verification/confirm:ip']);
    assert.deepEqual(trace, []);
    assert.doesNotMatch(unavailable.data, /TEST_STORE_DOWN|quota store down/);
    quotas.state.fault = false;
    const malformed = await send('POST', '/auth/email/verification/confirm', { body: 'wrong shape' });
    assert.equal(malformed.status, 400);
    assert.deepEqual(quotas.calls, Array(2).fill('/auth/email/verification/confirm:ip'));
    assert.deepEqual(trace, []);
    const confirmed = await send('POST', '/auth/email/verification/confirm', { body: { token: 'verification-fixture' } });
    assert.equal(confirmed.status, 200, confirmed.data);
    assert.deepEqual(trace, [{ token: 'verification-fixture' }]);
  }, { warmup: false, accountOverrides: { async verifyEmail(input) { trace.push(input); } } });
});
