'use strict';

const crypto = require('node:crypto');
const { markVerifiedEmail } = require('./email-verification-authority');
const { hasMailboxProof, activationLockKey } = require('./pending-signup-runtime');
const { poolLimitError } = require('./pool-reservations');
const { exclusiveIdentityWrite, emailKey, withIdentityKey } = require('./identity-claims');
const { RESERVATION_TTL_MS, createIdentityInstallations, releaseInstallation } = require('./identity-installations');
const { createSessionAuthority } = require('./session-authority');

function coded(message, code, extras = {}) {
  return Object.assign(new Error(message), { code, ...extras });
}

function stableUserId(signupId) {
  const value = String(signupId || '').trim();
  if (!value) throw coded('Signup id is required.', 'SIGNUP_ID_REQUIRED');
  return `usr_${crypto.createHash('sha256').update(`signup\0${value}`).digest('hex').slice(0, 24)}`;
}

function normalizeUsernameBase(value) {
  const base = String(value || '').trim().toLowerCase().replace(/[^a-z0-9._]/g, '').slice(0, 20);
  if (!/^[a-z0-9._]{3,20}$/.test(base)) throw coded('Signup username base is invalid.', 'USERNAME_BASE_INVALID');
  return base;
}

function usernameSeed(userId) {
  return Number.parseInt(crypto.createHash('sha256').update(`username\0${String(userId || '')}`).digest('hex').slice(0, 8), 16) % 10_000;
}

async function withCasefoldUsernameClaim(client, rawBase, userId, work) {
  const base = normalizeUsernameBase(rawBase);
  const lockKey = `username-base:${base}`;
  await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
  try {
    const seed = usernameSeed(userId);
    for (let offset = 0; offset < 10_000; offset += 1) {
      const suffix = String((seed + offset) % 10_000).padStart(4, '0');
      const candidate = `${base}#${suffix}`;
      const occupied = await client.query('SELECT id FROM users WHERE lower(username)=lower($1) LIMIT 1', [candidate]);
      if (occupied.rows.length) continue;
      return await work(candidate);
    }
    throw coded('No BeatGaler username discriminator is available.', 'USERNAME_SPACE_EXHAUSTED');
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]); } catch {}
  }
}

function errorCode(error) {
  return String(error?.code || 'SIGNUP_ACTIVATION_FAILED').slice(0, 120);
}

function permanentActivationError(error) {
  return new Set([
    'AUTH_BRIDGE_EMAIL_CONFLICT',
    'AUTH_BRIDGE_USER_ID_CONFLICT',
    'EMAIL_CONFLICT_DURING_ACTIVATION',
    'INSTALLATION_CONFLICT',
    'INSTALLATION_ID_INVALID',
  ]).has(String(error?.code || ''));
}

function authoritativeBridgeInput(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    username: row.username || null,
    usernameSource: row.username_source || 'beatgaler',
    email: row.email || null,
    passwordHash: row.password_hash || null,
    passwordSalt: row.password_salt || null,
    createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
  };
}

// Like `vaults.read`, it returns no vault for a deleted account.
async function loadAuthoritativeUser(client, userId) {
  const result = await client.query(`
    SELECT u.id,u.username,u.username_source,u.email,u.password_hash,u.password_salt,u.created_at,
           v.telegram_chat_id,v.title AS vault_title,v.created_at AS vault_created_at
    FROM users u
    LEFT JOIN vaults v ON v.user_id=u.id
      AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id=v.user_id)
    WHERE u.id=$1
    LIMIT 1
  `, [String(userId)]);
  return result.rows[0] || null;
}

// All the SQL of an activation's client goes through here. After its only release, nothing else is sent: discarding it
// closes the connection, so PostgreSQL ends its transaction and frees its locks.
function exclusiveClient(client) {
  let released = false;
  let pending = 0;
  function requireOpen() {
    // The same answer as any other unavailable authority.
    if (released) throw coded('The signup activation connection is closed.', 'SESSION_AUTHORITY_UNAVAILABLE');
  }
  return {
    requireOpen,
    busy: () => pending > 0,
    on: (...args) => client.on(...args),
    removeListener: (...args) => client.removeListener(...args),
    async query(...args) {
      requireOpen();
      pending += 1;
      try {
        return await client.query(...args);
      } finally {
        pending -= 1;
      }
    },
    release(discard) {
      if (released) return;
      released = true;
      client.release(discard);
    },
  };
}

// Renews with this client's connection, in its own short transaction, and with the same errors as the authority.
function renewWith(client) {
  const pool = { connect: async () => ({
    query: statement => client.query(statement),
    on: client.on,
    removeListener: client.removeListener,
    // The activation keeps its client, unless the transaction may still be open or its outcome is unknown.
    release(error) { if (error) client.release(true); },
  }) };
  return createSessionAuthority({ installations: createIdentityInstallations({ pool }) }).installations.renew;
}

// The same shape as `vaults.read`, so the activation reads its vault with the client it already holds.
function authoritativeVault({ telegram_chat_id, vault_title, vault_created_at }) {
  return telegram_chat_id ? { telegram_chat_id, title: vault_title, created_at: vault_created_at } : null;
}

async function loadEmailOwner(client, email) {
  const result = await client.query('SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1', [String(email || '')]);
  return result.rows[0] || null;
}

async function runLedgerStep(client, signupId, step, work) {
  const key = `signup:${signupId}:${step}`;
  const current = await client.query('SELECT state,external_ref FROM auth_provisioning_ledger WHERE signup_id=$1 AND step=$2', [signupId, step]);
  if (String(current.rows[0]?.state || '') === 'DONE') return current.rows[0].external_ref || {};

  await client.query(`
    INSERT INTO auth_provisioning_ledger(signup_id,step,state,idempotency_key,attempt_count,started_at,updated_at)
    VALUES($1,$2,'RUNNING',$3,1,now(),now())
    ON CONFLICT(signup_id,step) DO UPDATE SET
      state='RUNNING',attempt_count=auth_provisioning_ledger.attempt_count+1,
      started_at=COALESCE(auth_provisioning_ledger.started_at,now()),last_error_code=NULL,updated_at=now()
  `, [signupId, step, key]);

  try {
    const ref = await work();
    const safeRef = ref && typeof ref === 'object' && !Array.isArray(ref) ? ref : {};
    await client.query(`UPDATE auth_provisioning_ledger
      SET state='DONE',external_ref=$3::jsonb,last_error_code=NULL,completed_at=now(),updated_at=now()
      WHERE signup_id=$1 AND step=$2`, [signupId, step, JSON.stringify(safeRef)]);
    return safeRef;
  } catch (error) {
    await client.query(`UPDATE auth_provisioning_ledger
      SET state='RETRYABLE',last_error_code=$3,updated_at=now()
      WHERE signup_id=$1 AND step=$2`, [signupId, step, errorCode(error)]).catch(() => {});
    throw error;
  }
}

function createSignupActivationCoordinator({
  pool,
  service,
  getBridge,
  flushAuthority,
  installations,
  reservations,
  now = () => Date.now(),
  staleMs = 5 * 60_000,
} = {}) {
  if (!pool || typeof pool.connect !== 'function') throw new Error('Signup activation requires PostgreSQL.');
  if (!service || typeof service.claimActivation !== 'function') throw new Error('Signup activation requires pending signup service.');
  if (typeof getBridge !== 'function') throw new Error('Signup activation requires a server-core bridge resolver.');
  if (typeof flushAuthority !== 'function') throw new Error('Signup activation requires control-plane flush authority.');
  if (typeof installations?.reserve !== 'function') throw new Error('Signup activation requires the installation authority.');
  const activationStaleMs = Math.max(60_000, Number(staleMs));

  async function activateAccount({ signupId, continuationSecret } = {}) {
    const id = String(signupId || '').trim();
    const continuation = String(continuationSecret || '').trim();
    const initial = await service.status({ signupId: id, continuationSecret: continuation });
    if (!initial) throw coded('Signup continuation is invalid.', 'SIGNUP_CONTINUATION_INVALID');

    const client = exclusiveClient(await pool.connect());
    const lockKey = activationLockKey(id);
    let activeCommitted = false;
    let reservation = null;
    // Set only when PostgreSQL confirms the lock, and cleared if this client may still have a transaction open.
    let locked = false;
    // PostgreSQL frees the lock when this client's connection ends, and another run can start. So this client changes the
    // state and the ledger, and renews and releases the reservation: without its lock, this run changes none of them.
    const renew = renewWith(client);
    let renewal = null;
    // beforeEffect runs right before creating the account or the Telegram group. Every run of a signup uses the same
    // token, so a late renewal could extend the next run's reservation. Nothing starts once the signal aborts. A renewal
    // that already started ends with the connection that holds the lock, and this run waits for it before unlocking. It
    // can also close that connection, even after it succeeds: without the lock, nothing can be created.
    async function beforeEffect({ signal } = {}) {
      signal?.throwIfAborted();
      await client.query('SELECT 1');
      signal?.throwIfAborted();
      if (!reservation) return;
      renewal = renew(reservation);
      await renewal;
      client.requireOpen();
    }
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
      locked = true;
      const stateResult = await client.query('SELECT * FROM pending_signups WHERE id=$1 LIMIT 1', [id]);
      let pending = stateResult.rows[0] || null;
      if (!pending) throw coded('Pending signup was not found.', 'SIGNUP_NOT_FOUND');

      if (String(pending.status) === 'ACTIVE') {
        activeCommitted = true;
        const userId = String(pending.activated_user_id || stableUserId(id));
        const authoritative = await loadAuthoritativeUser(client, userId);
        if (!authoritative) throw coded('Active signup user is missing from PostgreSQL.', 'AUTH_USER_DURABILITY_FAILED');
        const bridge = getBridge();
        if (bridge) bridge.adoptAuthoritativeUser(authoritativeBridgeInput(authoritative));
        await markVerifiedEmail(pool, userId, pending.email_normalized, {
          verifiedAt: pending.verified_at ? new Date(pending.verified_at).toISOString() : new Date(now()).toISOString(),
        });
        return {
          status: 'ACTIVE',
          user_id: userId,
          username: authoritative?.username || null,
          session_required: true,
        };
      }

      if (!hasMailboxProof(pending)) throw coded('Signup is not verified.', 'SIGNUP_NOT_VERIFIED');

      if (['ACTIVATING','PROVISIONING'].includes(String(pending.status))) {
        const updatedAt = pending.updated_at ? new Date(pending.updated_at).getTime() : 0;
        if (updatedAt && now() - updatedAt < activationStaleMs) {
          return { status: String(pending.status), signup_pending: true };
        }
        await client.query("UPDATE pending_signups SET status='RETRYABLE',updated_at=now() WHERE id=$1", [id]);
      }

      // Reserve before creating the account. Two runs of one signup share this token and cannot be told apart, so the
      // activation lock must outlive the release. A resumed signup may already own the installation.
      const installationId = String(pending.installation_id || '').trim();
      if (installationId) {
        reservation = {
          installationId, token: `signup:${id}`, userId: stableUserId(id),
          ttlMs: Math.min(RESERVATION_TTL_MS, activationStaleMs),
        };
        const outcome = await installations.reserve(reservation);
        if (outcome === 'conflict') throw coded('Installation belongs to another account.', 'INSTALLATION_CONFLICT');
        if (outcome === 'busy') throw coded('Installation claim is busy.', 'INSTALLATION_CLAIM_BUSY');
      }

      const claimed = await service.claimActivation({ signupId: id, continuationSecret: continuation, db: client });
      if (!claimed?.claimed && String(claimed?.row?.status || '') === 'ACTIVE') {
        activeCommitted = true;
        return { status: 'ACTIVE', user_id: String(claimed.row.activated_user_id || stableUserId(id)), session_required: true };
      }
      pending = claimed.row;
      await service.setActivationState(id, 'PROVISIONING', { db: client });

      const bridge = getBridge();
      if (!bridge) throw coded('Server-core activation bridge is unavailable.', 'AUTH_BRIDGE_UNAVAILABLE');
      const userId = String(pending.activated_user_id || stableUserId(id));

      const userRef = await runLedgerStep(client, id, 'user', () => exclusiveIdentityWrite(() => withIdentityKey(client, emailKey(pending.email_normalized), async () => {
        let authoritative = await loadAuthoritativeUser(client, userId);
        if (!authoritative) {
          const emailOwner = await loadEmailOwner(client, pending.email_normalized);
          if (emailOwner && String(emailOwner.id) !== userId) {
            throw coded('Email was claimed by another account before activation completed.', 'EMAIL_CONFLICT_DURING_ACTIVATION');
          }
          await withCasefoldUsernameClaim(client, pending.username_base, userId, async username => {
            // The waits since `reserve` are bounded, but together they can exceed a short reservation (60 s).
            await beforeEffect();
            bridge.adoptOrCreatePasswordUser({
              id: userId,
              username,
              usernameBase: pending.username_base,
              email: pending.email_normalized,
              passwordHash: pending.password_hash,
              passwordSalt: pending.password_salt,
              createdAt: pending.created_at ? new Date(pending.created_at).getTime() : now(),
            });
            // Hold the username-base advisory lock until PostgreSQL confirms
            // the exact username, preventing another process from choosing it.
            await flushAuthority();
          });
          authoritative = await loadAuthoritativeUser(client, userId);
          if (!authoritative) throw coded('Activated user was not durable after control-plane flush.', 'AUTH_USER_DURABILITY_FAILED');
        } else {
          bridge.adoptAuthoritativeUser(authoritativeBridgeInput(authoritative));
        }
        return { user_id: userId, username: authoritative.username };
      })));

      // A crash after the durable user ledger commit must not skip this
      // idempotent verification write on the next activation attempt.
      await markVerifiedEmail(pool, userId, pending.email_normalized, {
        verifiedAt: pending.verified_at ? new Date(pending.verified_at).toISOString() : new Date(now()).toISOString(),
      });
      const durableUser = await loadAuthoritativeUser(client, userId);
      if (!durableUser) throw coded('Activation user is missing after its ledger step.', 'AUTH_USER_DURABILITY_FAILED');
      bridge.adoptAuthoritativeUser(authoritativeBridgeInput(durableUser));

      const vaultRef = await runLedgerStep(client, id, 'vault', async () => {
        const authoritative = await loadAuthoritativeUser(client, userId);
        if (!authoritative) throw coded('Activation user disappeared before storage provisioning.', 'AUTH_USER_DURABILITY_FAILED');
        bridge.adoptAuthoritativeUser(authoritativeBridgeInput(authoritative));
        // The ledger only records progress: the vault authority decides whether to create a group. This client has no open
        // transaction, so the authority never waits for a row that this activation locks, and nothing else needs its lock.
        try {
          await bridge.ensureStorage(userId, { vault: authoritativeVault(authoritative), beforeCreate: beforeEffect });
        } finally {
          // The storage can abandon this check. A renewal has its own deadline, and no other statement of this client can
          // run inside its transaction, not even the one that records this failure. Nor can one wait behind `SELECT 1`.
          await renewal?.catch(() => {});
          if (client.busy()) client.release(true);
        }
        await flushAuthority();
        const durable = await loadAuthoritativeUser(client, userId);
        if (!durable?.telegram_chat_id) throw coded('Vault was not durable after its assignment.', 'AUTH_VAULT_DURABILITY_FAILED');
        return { user_id: userId, telegram_chat_id: String(durable.telegram_chat_id) };
      });
      // A DONE ledger row skips its work after restart. Reload the durable
      // assignment so installation binding and session issuance have a user.
      const durableVault = await loadAuthoritativeUser(client, userId);
      if (!durableVault?.telegram_chat_id) throw coded('Vault is missing after its ledger step.', 'AUTH_VAULT_DURABILITY_FAILED');
      bridge.adoptAuthoritativeUser(authoritativeBridgeInput(durableVault));

      if (reservation) {
        await runLedgerStep(client, id, 'installation', async () => {
          await installations.linkNewAccount({ userId, installation: { installationId, token: reservation.token } });
          return { user_id: userId, installation_id: installationId };
        });
        // A DONE ledger row skips its work after restart, so check that the link still exists.
        if (await installations.owner(installationId) !== userId) {
          throw coded('Installation claim is missing after its ledger step.', 'INSTALLATION_DURABILITY_FAILED');
        }
      }

      await service.setActivationState(id, 'ACTIVE', { userId, db: client });
      activeCommitted = true;
      return {
        status: 'ACTIVE',
        signup_pending: false,
        user_id: userId,
        username: userRef.username || null,
        storage_ready: Boolean(vaultRef.telegram_chat_id),
      };
    } catch (error) {
      const code = errorCode(error);
      // A failed claim can leave its transaction open. ROLLBACK also succeeds if there is none.
      locked &&= (await client.query('ROLLBACK').catch(() => null))?.command === 'ROLLBACK';
      if (locked && !activeCommitted) {
        if (permanentActivationError(error)) {
          await client.query("UPDATE pending_signups SET status='CANCELLED',updated_at=now() WHERE id=$1 AND status<>'ACTIVE'", [id]).catch(() => {});
        } else {
          await service.setActivationState(id, 'RETRYABLE', { errorCode: code, db: client }).catch(() => {});
        }
      }
      throw error;
    } finally {
      // Also after an uncertain reserve. If this fails, the reservation expires or the same signup resumes with it.
      // Another run has the same token, so only the client that holds the lock can release it.
      let unlocked = false;
      if (locked) {
        if (reservation) await releaseInstallation((sql, values) => client.query(sql, values), reservation).catch(() => {});
        // The second call frees the username lock if its own unlock failed.
        const result = await client.query(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked, pg_advisory_unlock_all()', [lockKey],
        ).catch(() => null);
        unlocked = result?.rows?.[0]?.unlocked === true;
      }
      // Otherwise discard the client: closing its connection ends its transaction and frees its locks.
      client.release(!unlocked);
    }
  }

  // Session issuance is deliberately after the durable ACTIVE transition and after releasing the activation client,
  // because `issue` waits for legacy writes and acquires its own client. If only session delivery fails, the account stays
  // ACTIVE and the user can retry verification or sign in with email and password.
  async function activate(input) {
    const release = reservations?.reserve('signup:' + input?.signupId, 1, Math.max(1, reservations.capacity - 1));
    if (reservations && !release) throw poolLimitError();
    let result;
    try { result = await activateAccount(input); } finally { release?.(); }
    if (result.signup_pending !== false) return result; // This attempt did not activate the account.
    const bridge = getBridge();
    const token = await bridge.createSession(result.user_id);
    return { ...result, account: await bridge.publicPayload(result.user_id, token) };
  }

  return {
    activate,
    recoverStale: options => service.recoverStaleActivations(options),
  };
}

module.exports = {
  stableUserId,
  normalizeUsernameBase,
  usernameSeed,
  withCasefoldUsernameClaim,
  errorCode,
  permanentActivationError,
  authoritativeBridgeInput,
  loadAuthoritativeUser,
  loadEmailOwner,
  runLedgerStep,
  createSignupActivationCoordinator,
};
