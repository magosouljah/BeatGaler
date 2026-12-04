'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { accountInventory, canReuseSignup } = require('../identity-account-inventory');
const { stableUserId } = require('../signup-activation-coordinator');

test('inventory projects opaque operator rows, keeps attempts occupying capacity and alerts at threshold', () => {
  const now = 1_000_000;
  const user = { id: stableUserId('provisional'), provisional_id: 'signup:provisional', created_at: 10 };
  const orphan = stableUserId('orphan');
  const archived = stableUserId('archived');
  const snapshot = { now, users: [user, { id: archived, username: 'private-name', email: 'private@example.test' }],
    signups: [
      { id: 'provisional', status: 'CANCELLED', activation_error: 'EMAIL_TAKEN' },
      { id: 'orphan', status: 'EXPIRED' },
      { id: 'archived', status: 'ACTIVE', archived_at: 5, verified_at: 3, activated_user_id: archived },
    ],
    vaults: [{ user_id: user.id, telegram_chat_id: 'private-chat', exclusive: true, used: true },
      { user_id: orphan, telegram_chat_id: 'private-chat' }],
    attempts: [{ id: 'private-attempt', user_id: 'another', created_at: now - 900_000 },
      { id: 'private-attempt-2', user_id: stableUserId('archived'), created_at: now - 900_000, telegram_chat_id: 'private-chat' }],
    tombstones: [],
    evidenceBySignup: new Map(),
    capacity: { used: 8, limit: 10 },
  };
  const before = structuredClone(snapshot);
  const result = accountInventory(snapshot);
  assert.deepEqual(snapshot, before);
  assert.deepEqual(result.alerts, ['ATTEMPT_WITHOUT_VAULT', 'CAPACITY_AT_80_PERCENT', 'EMAIL_TAKEN']);
  assert.deepEqual(result.capacity, { used: 8, limit: 10 });
  assert.equal(result.entries.find(entry => entry.kind === 'provisional_vault').state, 'REVIEW');
  assert.equal(result.entries.find(entry => entry.kind === 'signup_vault_without_provisional').hasChat, true);
  assert.equal(result.entries.find(entry => entry.kind === 'signup_attempt_without_provisional').hasChat, true);
  assert.equal(result.entries.filter(entry => entry.kind === 'attempt_without_vault').length, 2);
  assert.equal(result.entries.filter(entry => entry.kind === 'archived_signup').length, 1);
  for (const entry of result.entries) {
    assert.match(entry.id, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(entry).sort(), ['ageMs', 'hasChat', 'id', 'kind', 'state']);
  }
  assert.doesNotMatch(JSON.stringify(result), /private|signup:provisional/);
});

test('each ledger stage needs matching evidence and an exact provisional', () => {
  const row = { id: 'sample', installation_id: 'install' };
  const userId = stableUserId(row.id);
  const user = { id: userId, provisional_id: 'signup:sample' };
  const ledger = (step, external_ref) => ({ step, state: 'DONE', idempotency_key: `signup:sample:${step}`, external_ref });
  const userEntry = ledger('user', { user_id: userId });
  const vaultEntry = ledger('vault', { user_id: userId, telegram_chat_id: '22' });
  const installEntry = ledger('installation', { user_id: userId, installation_id: 'install' });
  const evidence = { user, otherEffects: false, ledger: [userEntry] };
  assert.equal(canReuseSignup(row, evidence), true);
  const withAttempt = { ...evidence, attempt: { user_id: userId, telegram_chat_id: 22 }, ledger: [userEntry, vaultEntry] };
  assert.equal(canReuseSignup(row, withAttempt), true);
  const full = { ...withAttempt, installation: { installation_id: 'install', user_id: userId },
    ledger: [userEntry, vaultEntry, installEntry] };
  assert.equal(canReuseSignup(row, full), true);
  assert.equal(canReuseSignup(row, { ...full, user: null }), false);
  assert.equal(canReuseSignup(row, { ...full, installation: null }), false);
  assert.equal(canReuseSignup(row, { ...full, attempt: { ...full.attempt, telegram_chat_id: null } }), false);
  assert.equal(canReuseSignup(row, { ...full, ledger: [userEntry, { ...installEntry, idempotency_key: 'other' }] }), false);
  assert.equal(canReuseSignup(row, { ...full, ledger: [ledger('surprise', {})] }), false);
  assert.equal(canReuseSignup(row, { ...evidence, ledger: [{ ...userEntry, state: 'PENDING', attempt_count: 0, external_ref: {} }] }), true);
  assert.equal(canReuseSignup(row, { ...evidence,
    ledger: [{ ...userEntry, state: 'PENDING', attempt_count: 0, started_at: 1, external_ref: {} }] }), false);
});
