'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDeliveryPreparer } = require('../identity-account-delivery');
const { encryptSecretForStorage, decryptSecretFromStorage } = require('../secret-envelope');
const { createDeliveryDouble } = require('./helpers/identity-delivery-double.cjs');

const deliveryKinds = [
  ['signup_verification', { signupId: 'signup-1' }, 'challenge-1', {
    email: 'signup@example.test',
    link_token: 'sv_private-link',
    manual_code: '123-456',
    expires_at: '2026-12-02T10:10:00.000Z',
  }],
  ['email_verification', { userId: 'user-1' }, 'a'.repeat(64), { email: 'verify@example.test', token: 'private-verify' }],
  ['password_reset', { userId: 'user-1' }, 'b'.repeat(64), { email: 'reset@example.test', token: 'private-reset' }],
  ['email_change_confirmation', { userId: 'user-1' }, 'request-1', { email: 'new@example.test', token: 'private-change' }],
  ['email_changed_notice', { userId: 'user-1' }, 'request-1', { email: 'old@example.test' }],
];

for (const [kind, owner, subjectRef, secretPayload] of deliveryKinds) {
  test(`prepareDelivery projects the §7 delivery for ${kind}`, () => {
    const id = `out_${kind}`;
    const expiry = new Date('2026-12-09T10:00:00.000Z');
    const publicPayload = Object.freeze({ template: Object.freeze({ locale: 'es' }) });
    const input = Object.freeze({
      kind, ...owner, subjectRef, destinationHash: 'd'.repeat(64), publicPayload,
      secretPayload: Object.freeze(secretPayload),
      ...(owner.userId ? { expiresAt: expiry } : {}),
    });
    const original = structuredClone(input);
    let ids = 0;
    const calls = [];
    const prepareDelivery = createDeliveryPreparer({
      createId: () => { ids += 1; return id; },
      encrypt(plaintext, options) {
        calls.push([plaintext, options]);
        return { ciphertext: Buffer.from(options.aad), nonce: Buffer.from('fixed-nonce'), keyVersion: 3 };
      },
    });

    const delivery = prepareDelivery(input);
    const aad = `auth-delivery:${id}`;
    assert.equal(ids, 1);
    assert.deepEqual(calls, [[JSON.stringify(secretPayload), { aad }]], 'AAD binds the generated ID');
    assert.deepEqual(input, original, 'preparation preserves the input');
    const { secret, ...publicFields } = delivery;
    for (const value of Object.values(secretPayload)) {
      assert.equal(JSON.stringify(publicFields).includes(value), false, 'public fields exclude plaintext secrets');
    }
    assert.deepEqual(delivery, {
      id,
      kind,
      userId: owner.userId ?? null,
      signupId: owner.signupId ?? null,
      subjectRef,
      destinationHash: 'd'.repeat(64),
      publicPayload: { template: { locale: 'es' } },
      secret: {
        ciphertext: Buffer.from(aad).toString('base64'),
        nonce: Buffer.from('fixed-nonce').toString('base64'),
        keyVersion: 3,
      },
      expiresAt: owner.userId ? expiry : null,
    }, 'delivery keys, values and types match §7');
    assert.notStrictEqual(delivery.publicPayload.template, input.publicPayload.template);
  });
}

test('prepareDelivery works with the existing storage envelope', () => {
  const key = Buffer.alloc(32, 7);
  const prepareDelivery = createDeliveryPreparer({
    createId: () => 'out_existing',
    encrypt: (plaintext, { aad }) => encryptSecretForStorage(plaintext, { aad, key, keyVersion: 3 }),
  });
  const input = {
    kind: 'email_changed_notice', userId: 'user-1', subjectRef: 'request-1',
    destinationHash: 'd'.repeat(64), secretPayload: { email: 'old@example.test' },
    expiresAt: new Date('2026-12-09T10:00:00.000Z'),
  };
  const { secret, publicPayload } = prepareDelivery(input);
  input.secretPayload.email = 'current@example.test';
  const stored = {
    ciphertext: Buffer.from(secret.ciphertext, 'base64'),
    nonce: Buffer.from(secret.nonce, 'base64'),
    keyVersion: secret.keyVersion,
  };
  assert.deepEqual(publicPayload, {});
  let plaintext;
  assert.doesNotThrow(() => {
    plaintext = decryptSecretFromStorage(stored, {
      aad: 'auth-delivery:out_existing', resolveKey: () => key,
    });
  }, 'the existing envelope accepts the stored delivery');
  assert.deepEqual(JSON.parse(plaintext), { email: 'old@example.test' });
});

function row(id, fields = {}) {
  return {
    id, kind: 'email_verification', userId: 'owner-1', signupId: null,
    subjectRef: 'a'.repeat(64), destinationHash: 'd'.repeat(64), publicPayload: {},
    secret: { ciphertext: 'Y2lwaGVy', nonce: 'bm9uY2U=', keyVersion: 3 },
    expiresAt: new Date('2026-12-09T10:00:00.000Z'),
    state: 'PENDING', claimId: null, claimUntil: null,
    ...fields,
  };
}

// This in-memory double models rollback for tests. It does not demonstrate atomicity or locking.
test('enqueue inserts exactly one row using the supplied transaction', async () => {
  const double = createDeliveryDouble([row('existing')]);
  const delivery = row('new');
  await double.transact(tx => {
    assert.deepEqual(double.enqueue(tx, delivery), { id: delivery.id });
    assert.deepEqual(double.snapshot(), [row('existing')], 'enqueue must use the supplied transaction');
  });
  assert.deepEqual(double.snapshot(), [row('existing'), delivery]);
});

test('enqueue rejects a repeated ID and preserves the first insertion', async () => {
  const double = createDeliveryDouble();
  const first = row('same');
  await double.transact(tx => double.enqueue(tx, first));
  await assert.rejects(
    double.transact(tx => double.enqueue(tx, row('same', { destinationHash: 'e'.repeat(64) }))),
    /Duplicate delivery ID/,
    'a repeated ID must not replace the first row',
  );
  assert.deepEqual(double.snapshot(), [first]);
});

test('cancelDeliveries requires exactly one owner and supports either owner key', async () => {
  const initial = [
    row('user'),
    row('signup', { kind: 'signup_verification', userId: null, signupId: 'owner-1', expiresAt: null }),
  ];
  const double = createDeliveryDouble(initial);
  for (const filter of [{}, { userId: null, signupId: null }, { userId: 'owner-1', signupId: 'owner-1' }]) {
    await assert.rejects(double.transact(tx => double.cancelDeliveries(tx, filter)), /exactly one owner/);
  }
  assert.deepEqual(double.snapshot(), initial);
  assert.equal(await double.transact(tx => double.cancelDeliveries(tx, { signupId: 'owner-1' })), 1);
  assert.deepEqual(double.snapshot().map(({ state }) => state), ['PENDING', 'CANCELLED']);
  assert.equal(await double.transact(tx => double.cancelDeliveries(tx, { userId: 'owner-1', signupId: null })), 1);
  assert.deepEqual(double.snapshot().map(({ state }) => state), ['CANCELLED', 'CANCELLED']);
});

test('cancelDeliveries preserves other owners and final rows and clears claims', async () => {
  const sending = row('sending', { state: 'SENDING', claimId: 'claim-1', claimUntil: new Date('2026-12-02T10:01:00.000Z') });
  const retry = row('retry', { state: 'RETRYABLE' });
  const finalRows = ['SENT', 'FAILED', 'CANCELLED'].map(state => row(state, { state }));
  const otherOwner = row('other', { userId: 'owner-2' });
  const otherKind = row('other-kind', { kind: 'password_reset' });
  const otherSubject = row('other-subject', { subjectRef: 'b'.repeat(64) });
  const double = createDeliveryDouble([sending, retry, ...finalRows, otherOwner, otherKind, otherSubject]);

  const count = await double.transact(tx => double.cancelDeliveries(tx, {
    userId: sending.userId, kind: sending.kind, subjectRef: sending.subjectRef,
  }));
  const [afterSending, afterRetry, ...remaining] = double.snapshot();
  assert.deepEqual(remaining.slice(0, 3), finalRows, 'final rows stay unchanged');
  assert.deepEqual(remaining[3], otherOwner, 'another owner stays unchanged');
  assert.deepEqual(remaining.slice(4), [otherKind, otherSubject], 'kind and subjectRef restrict cancellation');
  assert.equal(count, 2);
  assert.deepEqual(afterSending, { ...sending, state: 'CANCELLED', claimId: null, claimUntil: null });
  assert.deepEqual(afterRetry, { ...retry, state: 'CANCELLED' });
});

test('transaction double discards changes when work fails before or after enqueue', async () => {
  const initial = [row('existing')];
  const double = createDeliveryDouble(initial);
  const failure = new Error('simulated transaction failure');
  for (const failureAfterEnqueue of [false, true]) {
    await assert.rejects(double.transact(async tx => {
      double.cancelDeliveries(tx, { userId: 'owner-1' });
      if (failureAfterEnqueue) double.enqueue(tx, row('new'));
      await Promise.resolve();
      throw failure;
    }), error => error === failure);
    assert.deepEqual(double.snapshot(), initial, 'failed transaction leaves zero changes');
  }
});
