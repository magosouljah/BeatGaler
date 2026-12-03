'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { account, withCloud } = require('./helpers/composition-cloud.cjs');
const { sha256String } = require('../auth-helpers');
const { failure } = require('../identity-command');

test('composed login withholds its credentials until the authority confirms and confines an uncertain write', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let rawIssue;
  let nextOutcome = 'pending';
  await withCloud(async (_app, send, { authority: { port } }) => {
    const body = { email: account.email, password: account.password, beatgalerUserId: account.beatgalerUserId };
    const login = () => send('POST', '/auth/login', { headers: { 'x-beatgaler-client': 'web' }, body });
    let delivered = false;
    const pending = login().then(response => { delivered = true; return response; });
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('the login bypassed authority issuance'))]);
      const health = await send('GET', '/healthz');
      assert.equal(health.status, 200);
      assert.equal(delivered, false, 'the response must wait for the command acknowledgement');
    } finally {
      release.resolve();
    }
    const confirmed = await pending;
    assert.equal(confirmed.status, 200, confirmed.data);
    assert.equal(JSON.parse(confirmed.data).token, undefined);
    const cookie = confirmed.headers['set-cookie'][0].split(';', 1)[0];
    const rawToken = cookie.split('=')[1];
    assert.equal((await port.resolve(sha256String(rawToken))).user_id, account.id);
    const rejected = await login();
    assert.equal(rejected.status, 503, rejected.data);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal(JSON.parse(rejected.data).token, undefined);
    assert.doesNotMatch(rejected.data, /fixture SQL detail|IDENTITY_COMMIT_INDETERMINATE/);
    assert.equal((await login()).status, 200, 'the next command can proceed');
    assert.equal((await port.resolve(sha256String(rawToken))).user_id, account.id);
  }, {
    requestTimeoutMs: 10_000,
    seedAuthority(memory) { rawIssue = memory.reopen().sessions.issue; },
    sessionOverrides: {
      async issue(input) {
        if (nextOutcome === 'pending') {
          entered.resolve();
          await release.promise;
          nextOutcome = 'indeterminate';
        } else if (nextOutcome === 'indeterminate') {
          nextOutcome = 'healthy';
          throw Object.assign(failure('IDENTITY_COMMIT_INDETERMINATE'), { message: 'fixture SQL detail' });
        }
        return rawIssue(input);
      },
    },
  });
});
