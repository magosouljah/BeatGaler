'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { startAccountMailWorker } = require('../account-mail-worker');
const { createDeliveryProcessor } = require('../identity-account-delivery');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');

function fixture() {
  let at = 0;
  const secret = { email: 'previous@example.test' };
  const db = createDeliveryDouble([{
    id: 'out-test', userId: 'test-user', kind: 'email_changed_notice', expiresAt: new Date(700_000),
    state: 'PENDING', attempts: 0, secret,
  }], { now: () => at, readCurrent: () => ({ deleted: false, userId: 'test-user' }) });
  const processor = createDeliveryProcessor({ store: db.store, decrypt: async input => input,
    createClaimId: randomUUID, alert: assert.fail });
  const completions = [];
  let sweeps = 0;
  let setups = 0;
  const accounts = {
    claimDelivery: processor.claim,
    completeDelivery(claim, outcome) {
      completions.push({ claim, outcome });
      return processor.complete(claim, outcome);
    },
    async cleanup() { sweeps += 1; },
  };
  return {
    db, accounts, completions, secret, count: () => [sweeps, setups],
    run: deps => startAccountMailWorker({ accounts, intervalMs: 2, now: () => at,
      clearExpiredSetups() { setups += 1; }, ...deps }),
    advance: ms => { at += ms; }, row: () => db.snapshot()[0],
  };
}

async function until(check) {
  for (let spin = 0; spin < 200; spin += 1) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('El worker no llegó al estado esperado');
}

test('H10: an unacknowledged claim sends nothing and is retried after its lease', async t => {
  const f = fixture();
  const alerts = [];
  const sent = [];
  f.db.doubtNextCommit(true);
  const worker = f.run({
    alert: code => alerts.push(code),
    send(message, options) {
      assert.equal(f.db.clientHeld(), false);
      assert.equal(options.sesTimeoutMs, 10_000);
      sent.push(message);
    },
  });
  t.after(worker.stop);
  await until(() => alerts.length === 1);
  assert.deepEqual(alerts, ['ACCOUNT_MAIL_PORT_FAILED']);
  assert.equal(f.row().state, 'SENDING');
  assert.deepEqual(sent, [], 'an uncertain claim yields zero SES requests');
  const firstClaim = f.row().claimId;
  f.advance(60_000);
  await until(() => f.row().state === 'SENT');
  assert.deepEqual(sent, [{ kind: 'email_changed_notice', secret: f.secret }]);
  assert.equal(f.completions.length, 1);
  assert.notEqual(f.completions[0].claim.claimId, firstClaim);
  assert.deepEqual(f.count(), [2, 2]);
});

for (const applied of [true, false]) {
  test(`H10: completion ACK lost after SES acceptance (applied=${applied})`, async t => {
    const f = fixture();
    const alerts = [];
    const sent = [];
    const worker = f.run({
      alert: code => alerts.push(code),
      async send(message) {
        assert.equal(f.db.clientHeld(), false, 'SES must run after the claim commits');
        sent.push(message);
        if (sent.length === 1) f.db.doubtNextCommit(applied);
      },
    });
    t.after(worker.stop);
    await until(() => alerts.length === 1);
    assert.deepEqual(f.completions.map(({ outcome }) => outcome), [{ ok: true }],
      'a lost completion ACK must not be recorded as a SES failure');
    assert.equal(f.row().state, applied ? 'SENT' : 'SENDING');
    if (!applied) {
      f.advance(60_000);
      await until(() => f.row().state === 'SENT');
      assert.deepEqual(sent, Array(2).fill({ kind: 'email_changed_notice', secret: f.secret }));
    }
  });
}

test('H10: a late worker cannot complete a newer worker claim', async t => {
  const f = fixture();
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const worker = f.run({ send: () => paused });
  t.after(async () => { release(); await worker.stop(); });
  await until(() => f.row().state === 'SENDING');
  const first = f.row().claimId;
  f.advance(60_000);
  const current = await f.accounts.claimDelivery();
  assert.notEqual(current.claimId, first);
  release();
  await until(() => f.completions.length === 1);
  assert.equal(f.row().claimId, current.claimId);
  assert.equal(f.row().state, 'SENDING');
  assert.equal(await f.accounts.completeDelivery(current, { ok: true }), true);
  assert.equal(f.row().state, 'SENT');
});
