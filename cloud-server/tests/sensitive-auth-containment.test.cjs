'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { failure } = require('../identity-command');
const { sha256String } = require('../auth-helpers');

test('a rejected disconnect leaves the session live and passes the actor and proof to the authority', async () => {
  const attempts = [];
  const permit = 'single-use-fixture';
  await withCloud(async (_app, send, { authority: { port } }) => {
    const userId = account.id;
    const token = await port.issue({ userId, proof: { kind: 'password', userId, generation: '1' } });
    const headers = { authorization: `Bearer ${token}` };
    const disconnect = body => send('POST', '/auth/oauth/disconnect', { headers, body });
    const refused = await disconnect({ provider: 'google' });
    assert.equal(refused.status, 401);
    assert.equal(JSON.parse(refused.data).code, 'REAUTH_REQUIRED');
    assert.deepEqual(attempts, []);
    const last = await disconnect({ provider: 'google', reauthToken: permit });
    assert.equal(last.status, 409, last.data);
    assert.equal(JSON.parse(last.data).code, 'LAST_SIGNIN_METHOD_REQUIRED');
    const sessionHash = sha256String(token);
    assert.deepEqual(attempts, [{ provider: 'google', actor: { userId, sessionHash, permitHash: sha256String(permit) } }]);
    assert.equal((await port.resolve(sessionHash)).user_id, userId);
  }, {
    accountOverrides: {
      async disconnectProvider(input) {
        attempts.push(input);
        throw failure('LAST_SIGNIN_METHOD_REQUIRED');
      },
    },
  });
});
