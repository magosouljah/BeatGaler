'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { sha256String } = require('../auth-helpers');

test('composed session resolution reads once, fails closed on an outage and observes revocation', async () => {
  let rawResolve;
  let resolutions = 0;
  let down = false;
  await withCloud(async (_app, send, memory) => {
    const { port } = memory.authority;
    const userId = account.id;
    const token = await port.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
    const sessionHash = sha256String(token);
    const view = headers => send('POST', '/auth/account', { rawWeb: true, headers, body: {} });
    assert.equal((await view({})).status, 401);
    assert.equal(resolutions, 0);
    const headers = { authorization: `Bearer ${token}` };
    assert.equal((await view(headers)).status, 200);
    assert.equal(resolutions, 1);
    down = true;
    const unavailable = await view(headers);
    assert.equal(unavailable.status, 503, unavailable.data);
    assert.equal(JSON.parse(unavailable.data).code, 'SESSION_AUTHORITY_UNAVAILABLE');
    assert.equal(unavailable.headers['set-cookie'], undefined);
    assert.doesNotMatch(unavailable.data, /private SQL detail/);
    assert.equal(resolutions, 2);
    down = false;
    await memory.reopen().sessions.revoke({ actor: { userId, sessionHash }, target: sessionHash });
    const revoked = await view(headers);
    assert.equal(revoked.status, 401, revoked.data);
    assert.equal(JSON.parse(revoked.data).code, 'SESSION_INVALID');
    assert.equal(resolutions, 3);
  }, {
    warmup: false,
    seedAuthority(memory) { rawResolve = memory.reopen().sessions.resolve; },
    sessionOverrides: {
      async resolve(hash) {
        resolutions++;
        if (down) throw new Error('private SQL detail');
        return rawResolve(hash);
      },
    },
  });
});
