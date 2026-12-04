'use strict';

// E5 · P6. The projection must give exactly the two current formats: the payload of `accountPublicPayload` (with the
// lifecycle status on the routes that add it) and the body of `/auth/account/export`. The goldens run the current code.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { accountPublicPayload } = require('../access-consumer-handlers');
const { accountPayload, accountExport } = require('../account-projection');
const { withCloud, account } = require('./helpers/composition-cloud.cjs');

const SECRETS = {
  passwordHash: 'secret-password-hash-0001', passwordSalt: 'secret-salt-0002', mfaSecret: 'JBSWY3DPEHPK3PXP',
  pendingMfaSecret: 'KRSXG5CTMVRXEZLU', accessToken: 'secret-access-token-0003', refreshToken: 'secret-refresh-token-0004',
  ciphertext: 'secret-ciphertext-0005', recovery: 'BGR-SECRET-0006', tokenHash: 'f'.repeat(64),
};

// Same rule as server-core.js:251-254 (`userProvider`), which is not exported.
function userProvider(user, provider) {
  const value = user?.providers?.[provider];
  return value && value.id ? value : null;
}

// Current account object (what the code reads today), with secrets that the formats must not show.
function currentUser(overrides = {}) {
  return {
    id: 'usr_projection', username: 'proj#0001', usernameSource: 'beatgaler', email: 'proj@example.test', createdAt: 1_700_000_000_000,
    passwordHash: SECRETS.passwordHash, passwordSalt: SECRETS.passwordSalt, mfaSecret: SECRETS.mfaSecret,
    pendingMfaSecret: SECRETS.pendingMfaSecret,
    providers: {
      google: { id: 'g-sub', email: 'proj@gmail.test', name: 'Proj', accessToken: SECRETS.accessToken, refreshToken: SECRETS.refreshToken,
        access_token_ciphertext: SECRETS.ciphertext, profileSyncedAt: '2026-01-02T03:04:05.000Z' },
      x: { id: 'x-sub', username: 'projx', name: 'Proj X', tokenExpiresAt: 1_800_000_000_000, refresh_token_ciphertext: SECRETS.ciphertext },
    },
    ...overrides,
  };
}

// The projection input that P9-B will build from PostgreSQL: the same visible fields, plus booleans instead of secrets.
// The secrets stay in it on purpose: the projection must ignore them.
function sourceOf(user, extra = {}) {
  return {
    user: { ...structuredClone(user), hasPassword: !!user.passwordHash, mfaEnabled: !!user.mfaSecret, recoveryCodes: [SECRETS.recovery],
      tokenHash: SECRETS.tokenHash },
    ...extra,
  };
}

const VARIANTS = [
  ['full, with vault', currentUser(), { telegram_chat_id: '-1001234567890', title: 'Vault' }],
  ['X name, no vault', currentUser({ usernameSource: 'x' }), null],
  ['no providers, no password, no MFA', currentUser({ providers: {}, passwordHash: '', mfaSecret: null }), null],
  ['empty email, providers without id', currentUser({ email: '', providers: { google: { email: 'g@x.test' }, x: { name: 'n' } } }), null],
  ['missing email and source, null provider', currentUser({ email: undefined, usernameSource: undefined, providers: { google: null } }), null],
];
const PLAN = { id: 'free', limits: { beats: 50 }, features: ['a'] };

test('payload: golden against the current accountPublicPayload (fields, order, types and nulls)', async () => {
  for (const [name, user, vault] of VARIANTS) {
    const current = await accountPublicPayload(user, 'session-token', { vault, resolveUserPlan: async () => PLAN, userProvider });
    const projected = accountPayload(sourceOf(user, { plan: PLAN, token: 'session-token', vault }));
    assert.equal(JSON.stringify(projected), JSON.stringify(current), name);
  }
});

test('the Cloud account payload and lifecycle endpoint share the authority status', async () => {
  await withCloud(async (_app, send, { authority: { port } }) => {
    const raw = await port.issue({ userId: account.id, proof: { kind: 'password', userId: account.id, generation: '1' } });
    const headers = { authorization: `Bearer ${raw}` };
    const call = async url => {
      const response = await send('POST', url, { headers, body: {} });
      assert.equal(response.status, 200, response.data);
      return JSON.parse(response.data);
    };
    const { ok, ...status } = await call('/auth/lifecycle/status');
    assert.equal(ok, true);
    assert.equal(status.email_verified, true);
    assert.equal(status.email_delivery_configured, false);
    assert.equal(status.mfa_recovery_remaining, 0);
    const view = await call('/auth/account');
    assert.equal(view.user.id, account.id);
    assert.equal(view.user.storage_ready, true);
    assert.deepEqual(Object.fromEntries(Object.keys(status).map(key => [key, view.user[key]])), status);
  });
});

// Fixed goldens: they fix the exact shape, also with a vault, which the export golden above does not reach.
test('both formats: literal goldens with dates, numbers and nulls', () => {
  const user = currentUser();
  const status = { email_verified: true, email_verified_at: '2026-03-04T05:06:07.000Z', email_delivery_configured: false,
    mfa_recovery_remaining: 8, retention_policy_configured: true };
  const vault = { telegram_chat_id: '-1001234567890', title: 'Vault' };
  assert.equal(JSON.stringify(accountPayload(sourceOf(user, { plan: PLAN, token: 'tk', vault, status }))), JSON.stringify({
    ok: true, token: 'tk', user: {
      id: 'usr_projection', username: 'proj#0001', username_source: 'beatgaler', official_username: false, email: 'proj@example.test',
      storage_ready: true, has_password: true, mfa_enabled: true, plan: PLAN,
      providers: { google: { connected: true, email: 'proj@gmail.test', name: 'Proj' }, x: { connected: true, username: 'projx', name: 'Proj X' } },
      email_verified: true, email_verified_at: '2026-03-04T05:06:07.000Z', email_delivery_configured: false, mfa_recovery_remaining: 8,
      retention_policy_configured: true,
    },
  }));
  assert.equal(JSON.stringify(accountExport(sourceOf(user, { vault, status, receiptId: 'export_ab', exportedAt: 1_800_000_000_123,
    installationIds: ['inst-1', 'inst-2'] }))), JSON.stringify({
    ok: true, receipt_id: 'export_ab', exported_at: '2027-01-15T08:00:00.123Z',
    export: {
      account: { id: 'usr_projection', username: 'proj#0001', email: 'proj@example.test', created_at: 1_700_000_000_000,
        email_verified: true, mfa_enabled: true },
      providers: [
        { provider: 'google', connected: true, id: 'g-sub', email: 'proj@gmail.test', name: 'Proj', profileSyncedAt: '2026-01-02T03:04:05.000Z' },
        { provider: 'x', connected: true, id: 'x-sub', name: 'Proj X', username: 'projx', tokenExpiresAt: 1_800_000_000_000 },
      ],
      linked_installations: [
        { installation_id: 'inst-1', storage_chat_id: -1001234567890, storage_chat_title: 'Vault' },
        { installation_id: 'inst-2', storage_chat_id: -1001234567890, storage_chat_title: 'Vault' },
      ],
    },
  }));
  // Without vault: null chat and the username as title; empty email stays '' in the export (`??`) but is null in the payload (`||`).
  const empty = currentUser({ email: '', createdAt: undefined });
  const noVault = accountExport(sourceOf(empty, { vault: null, status, receiptId: 'r', exportedAt: 0, installationIds: ['i'] }));
  assert.deepEqual(noVault.export.linked_installations, [{ installation_id: 'i', storage_chat_id: null, storage_chat_title: 'proj#0001' }]);
  assert.equal(noVault.export.account.email, '');
  assert.equal(noVault.export.account.created_at, null);
  assert.equal(noVault.exported_at, '1970-01-01T00:00:00.000Z');
  assert.equal(accountPayload(sourceOf(empty, { plan: PLAN, token: 't', vault: null })).user.email, null);
});

function objectsOf(value, found = new Set()) {
  if (value === null || typeof value !== 'object' || found.has(value)) return found;
  found.add(value);
  for (const child of Object.values(value)) objectsOf(child, found);
  return found;
}

test('the input does not change and the result shares no object with it', () => {
  const status = { email_verified: false, email_verified_at: null, email_delivery_configured: true, mfa_recovery_remaining: 0,
    retention_policy_configured: false };
  for (const [name, user, vault] of VARIANTS) {
    const source = sourceOf(user, { plan: structuredClone(PLAN), token: 'tk', vault, status: { ...status }, receiptId: 'r', exportedAt: 5,
      installationIds: ['a', 'b'] });
    const before = structuredClone(source);
    const inputObjects = objectsOf(source);
    for (const result of [accountPayload(source), accountExport(source), accountPayload({ ...source, status: undefined })]) {
      assert.deepEqual(source, before, `${name}: the projection changed its input`);
      for (const object of objectsOf(result)) assert.equal(inputObjects.has(object), false, `${name}: shared object in the result`);
    }
  }
});

test('no hash, token, code or ciphertext reaches either format', () => {
  const status = { email_verified: true, email_verified_at: null, email_delivery_configured: true, mfa_recovery_remaining: 8,
    retention_policy_configured: true };
  const source = sourceOf(currentUser(), { plan: PLAN, token: 'presented-token', vault: null, status, receiptId: 'r', exportedAt: 1,
    installationIds: ['i'] });
  for (const [format, result] of [['payload', accountPayload(source)], ['export', accountExport(source)]]) {
    const text = JSON.stringify(result);
    for (const [name, secret] of Object.entries(SECRETS)) assert.equal(text.includes(secret), false, `${format} shows ${name}`);
    assert.doesNotMatch(text, /ciphertext|refresh_?token|access_?token|password_?(hash|salt)|mfa_?secret|recovery_?codes|token_?hash/i, format);
  }
});
