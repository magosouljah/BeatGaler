'use strict';

// E5 · P6. Projection of an account into its two current public formats, without I/O and without consumers yet.
// `source` holds only what the formats show; any other field (hashes, salts, secrets, tokens, ciphertexts) is ignored.
//   source.user       { id, username, usernameSource, email, createdAt, hasPassword, mfaEnabled, providers }
//                     providers: { [provider]: { id, email, name, username, profileSyncedAt, tokenExpiresAt } }, in order
//   source.plan       plan object, as `resolveUserPlan` returns it (copied)
//   source.token      session token presented in the response (payload only)
//   source.vault      { telegram_chat_id, title } or null
//   source.status     { email_verified, email_verified_at, email_delivery_configured, mfa_recovery_remaining,
//                       retention_policy_configured }; in the payload, only for the routes that add it today
//   source.installationIds, source.receiptId, source.exportedAt (ms)   export only
// Both functions return new objects: nothing in the result shares a reference with `source`.

const EXPORTED_PROVIDER_FIELDS = Object.freeze(['id', 'email', 'name', 'username', 'profileSyncedAt', 'tokenExpiresAt']);
const STATUS_FIELDS = Object.freeze([
  'email_verified', 'email_verified_at', 'email_delivery_configured', 'mfa_recovery_remaining', 'retention_policy_configured',
]);

function copy(value) {
  return value !== null && typeof value === 'object' ? structuredClone(value) : value;
}

function requireUser(source) {
  const user = source?.user;
  if (!user || typeof user !== 'object') throw new TypeError('ACCOUNT_PROJECTION_USER_REQUIRED');
  return user;
}

// Same rule as `userProvider` (server-core.js): a provider counts only with an id.
function linkedProvider(user, provider) {
  const value = user.providers?.[provider];
  return value && value.id ? value : null;
}

function accountPayload(source) {
  const user = requireUser(source);
  const google = linkedProvider(user, 'google');
  const x = linkedProvider(user, 'x');
  const projected = {
    id: copy(user.id),
    username: copy(user.username),
    username_source: copy(user.usernameSource || 'beatgaler'),
    official_username: user.usernameSource === 'x',
    email: copy(user.email || null),
    storage_ready: !!source.vault,
    has_password: !!user.hasPassword,
    mfa_enabled: !!user.mfaEnabled,
    plan: copy(source.plan),
    providers: {
      google: google ? { connected: true, email: copy(google.email || null), name: copy(google.name || null) } : { connected: false },
      x: x ? { connected: true, username: copy(x.username || null), name: copy(x.name || null) } : { connected: false },
    },
  };
  // The lifecycle adds its status only to a user with an id (account-lifecycle.js, decorateUserPayload).
  if (source.status !== undefined && projected.id) {
    for (const field of STATUS_FIELDS) projected[field] = copy(source.status?.[field]);
  }
  return { ok: true, token: copy(source.token), user: projected };
}

function exportedProvider(provider, value) {
  if (!value || typeof value !== 'object') return null;
  const out = { provider, connected: true };
  for (const key of EXPORTED_PROVIDER_FIELDS) if (value[key] != null) out[key] = copy(value[key]);
  return out;
}

function accountExport(source) {
  const user = requireUser(source);
  if (!source.status || typeof source.status !== 'object') throw new TypeError('ACCOUNT_PROJECTION_STATUS_REQUIRED');
  const vault = source.vault;
  const installationIds = Array.isArray(source.installationIds) ? source.installationIds : [];
  return {
    ok: true,
    receipt_id: copy(source.receiptId),
    exported_at: new Date(source.exportedAt).toISOString(),
    export: {
      account: {
        id: copy(user.id),
        username: copy(user.username),
        email: copy(user.email ?? null),
        created_at: copy(user.createdAt ?? null),
        email_verified: copy(source.status.email_verified),
        mfa_enabled: Boolean(user.mfaEnabled),
      },
      providers: Object.entries(user.providers || {}).map(([provider, value]) => exportedProvider(provider, value)).filter(Boolean),
      linked_installations: installationIds.map(installationId => ({
        installation_id: copy(installationId),
        storage_chat_id: vault ? Number(vault.telegram_chat_id) : null,
        storage_chat_title: copy(vault?.title || user.username || null),
      })),
    },
  };
}

module.exports = { accountPayload, accountExport };
