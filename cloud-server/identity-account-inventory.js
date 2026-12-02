'use strict';

const { isDeepStrictEqual } = require('node:util');
const { stableUserId } = require('./signup-activation-coordinator');
const { sha256String } = require('./auth-helpers');

function ownsProvisional(user, signupId) {
  return user?.id === stableUserId(signupId) && user.provisional_id === `signup:${signupId}` &&
    ['email', 'username', 'username_source', 'password_hash', 'password_salt', 'password_hash_algorithm']
      .every(key => user[key] == null);
}

function ownsUnusedVault(vault, userId) {
  return vault?.user_id === userId && vault.telegram_chat_id != null &&
    vault.exclusive === true && vault.used === false;
}

function canReuseSignup(row, evidence) {
  const { user, tombstone, vault, attempt, installation, ledger, otherEffects } = evidence;
  const userId = stableUserId(row.id);
  if (row.activated_user_id != null || tombstone || otherEffects !== false) return false;
  if (!user) return !vault && !attempt && installation?.user_id !== userId && ledger.length === 0;
  if (!ownsProvisional(user, row.id)) return false;
  if (vault && !ownsUnusedVault(vault, userId)) return false;
  if (attempt && (attempt.user_id !== userId || (vault &&
      String(attempt.telegram_chat_id) !== String(vault.telegram_chat_id)))) return false;
  return ledger.every(entry => {
    const { step, state, attempt_count, started_at, completed_at, last_error_code, idempotency_key, external_ref } = entry;
    if (!['user', 'vault', 'installation'].includes(step) || idempotency_key !== `signup:${row.id}:${step}`) return false;
    if (state === 'PENDING' && attempt_count === 0 && !started_at && !completed_at && !last_error_code &&
        isDeepStrictEqual(external_ref, {})) return true;
    if (!['PENDING', 'RUNNING', 'DONE', 'RETRYABLE', 'FAILED'].includes(state)) return false;
    if (step === 'user') return isDeepStrictEqual(external_ref, { user_id: userId });
    if (step === 'vault') {
      const chat = vault?.telegram_chat_id ?? attempt?.telegram_chat_id;
      return chat != null && isDeepStrictEqual(external_ref, { user_id: userId, telegram_chat_id: String(chat) });
    }
    return !!row.installation_id && installation?.user_id === userId && installation.installation_id === row.installation_id &&
      isDeepStrictEqual(external_ref, { user_id: userId, installation_id: row.installation_id });
  });
}

// Operator projection of one consistent read. Capacity is supplied by the same
// read, including unresolved creations. Numeric dates are database milliseconds.
function accountInventory({ now, users, signups, vaults, attempts, tombstones, evidenceBySignup, capacity }) {
  const entries = [];
  const alerts = new Set();
  const byUser = new Map(users.map(user => [user.id, user]));
  const signupByUser = new Map(signups.map(signup => [stableUserId(signup.id), signup]));
  const vaultUsers = new Set(vaults.map(vault => vault.user_id));
  const deleted = new Set(tombstones.map(tombstone => tombstone.user_id));
  function add(kind, row, state, hasChat = false) {
    const id = row.id ?? row.user_id;
    entries.push({ id: sha256String(`inventory:${kind}:${id}`), kind, state, hasChat,
      ageMs: Math.max(0, now - (row.created_at ?? now)) });
  }
  for (const user of users) {
    if (user.provisional_id) add('provisional', user, deleted.has(user.id) ? 'TOMBSTONED' : 'PENDING', vaultUsers.has(user.id));
  }
  for (const signup of signups) {
    if (signup.archived_at != null) add('archived_signup', signup, 'ACTIVE');
    const userId = stableUserId(signup.id);
    const evidence = evidenceBySignup.get(signup.id);
    const user = byUser.get(userId);
    const ambiguous = signup.status === 'ACTIVE'
      ? signup.verified_at == null || signup.activated_user_id !== userId || !user?.username || user.provisional_id != null || deleted.has(userId)
      : !evidence || !canReuseSignup(signup, evidence);
    if (ambiguous) add('ambiguous_signup', signup, 'REVIEW', vaultUsers.has(userId));
    if (signup.activation_error === 'EMAIL_TAKEN') alerts.add('EMAIL_TAKEN');
  }
  for (const vault of vaults) {
    const user = byUser.get(vault.user_id);
    const signup = signupByUser.get(vault.user_id);
    if (user?.provisional_id) add('provisional_vault', vault,
      ownsUnusedVault(vault, vault.user_id) && !deleted.has(vault.user_id) ? 'PENDING' : 'REVIEW', vault.telegram_chat_id != null);
    else if (signup) add('signup_vault_without_provisional', vault, 'REVIEW', vault.telegram_chat_id != null);
  }
  for (const attempt of attempts) {
    const hasChat = attempt.telegram_chat_id != null;
    if (!vaultUsers.has(attempt.user_id)) {
      add('attempt_without_vault', attempt, hasChat ? 'EVIDENCE' : 'REVIEW', hasChat);
      if (now - attempt.created_at >= 15 * 60_000) alerts.add('ATTEMPT_WITHOUT_VAULT');
    }
    if (signupByUser.has(attempt.user_id) && !byUser.get(attempt.user_id)?.provisional_id) {
      add('signup_attempt_without_provisional', attempt, 'REVIEW', hasChat);
    }
  }
  if (capacity.limit > 0 && capacity.used >= capacity.limit * 0.8) alerts.add('CAPACITY_AT_80_PERCENT');
  entries.sort((left, right) => left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
  return { entries, capacity: { used: capacity.used, limit: capacity.limit }, alerts: [...alerts].sort() };
}

module.exports = { accountInventory, canReuseSignup, ownsProvisional, ownsUnusedVault };
