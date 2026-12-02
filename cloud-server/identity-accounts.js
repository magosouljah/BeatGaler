'use strict';

// E5 · P9-B. PostgreSQL adapter of the `sessions` + `sessions.accounts` port (contract §10, P8-A suite). It composes P2-A
// (identity-account-auth), P2-B (identity-account-mfa), P2-C (identity-account-delivery), P3 (identity-account-providers
// with identity-keys) and P4 (identity-signups) on real transactions (identity-transaction). P5 flows are RAM objects that
// the caller passes in. It lives beside the current API and is NOT connected before P10.
//
// One port command = one client and one transaction, sealed on `users.identity_command_id`, with the evidence (`ev`) of
// §2 deciding a lost COMMIT when there is one. KDF, network and mail stay outside; reads before a command never authorize.
// Errors leave the port with the contract names (§10): module codes are translated here, once (see contractError).

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomBytes, randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { normalizeEmail, sha256String } = require('./auth-helpers');
const { PASSWORD_HASH_ALGORITHM, hashPassword } = require('./password-kdf');
const { pgJson, pgText } = require('./identity-input');
const { failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { deterministicId } = require('./legacy-import-executor');
const { decryptSecretFromStorage, encryptSecretForStorage } = require('./secret-envelope');
const { normalizeSecretKeyring } = require('./secret-keyring');
const auth = require('./identity-account-auth');
const { createIdentityAccountMfa } = require('./identity-account-mfa');
const { createDeliveryPreparer, createDeliveryProcessor } = require('./identity-account-delivery');
const { createIdentityAccountProviders } = require('./identity-account-providers');
const { createIdentitySignups } = require('./identity-signups');
const { emailKey, lockIdentityKeys } = require('./identity-keys');
const { ACTIVE_PENDING_STATES } = require('./pending-signup-runtime');
const { createSealedCommand } = require('./identity-admission');
const { bindInstallation, lockInstallation: lockInstallationRow } = require('./identity-installations');
const { stableUserId } = require('./signup-activation-coordinator');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_RESERVATION_MS = 300_000;
const NOTICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HASH = /^[0-9a-f]{64}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const LIVE_USER = `u.provisional_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`;
const UNIQUE_EMAIL = `NOT EXISTS (SELECT 1 FROM users other
  WHERE other.id <> u.id AND lower(btrim(other.email)) = lower(btrim(u.email)))`;
const LIVE_SESSION = `FROM auth_sessions s JOIN users u ON u.id = s.user_id
  LEFT JOIN account_installations i ON i.installation_id = s.installation_id AND i.user_id = s.user_id
  LEFT JOIN vaults v ON v.user_id = s.user_id
  WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER}`;
const ms = column => `(extract(epoch from ${column}) * 1000)::float8`;
const NOW_MS = `SELECT ${ms('clock_timestamp()')} AS now`;

// pending_signups: the P4 store speaks database milliseconds; PostgreSQL keeps timestamptz.
const SIGNUP_TIMES = new Set(['challenge_expires_at', 'last_requested_at', 'last_sent_at', 'verified_at', 'expires_at',
  'created_at', 'updated_at', 'activation_until', 'archived_at']);
const SIGNUP_COLUMNS = ['id', 'email_normalized', 'username_base', 'password_hash', 'password_salt', 'installation_id',
  'continuation_hash', 'link_token_hash', 'manual_code_hash', 'challenge_expires_at', 'challenge_failures', 'resend_count',
  'last_requested_at', 'last_sent_at', 'status', 'verified_at', 'activated_user_id', 'expires_at', 'created_at',
  'updated_at', 'activation_id', 'activation_until', 'archived_at', 'activation_error'];
const SIGNUP_WRITABLE = new Set(SIGNUP_COLUMNS.filter(column => !['created_at', 'updated_at'].includes(column)));
const SIGNUP_SELECT = SIGNUP_COLUMNS.map(column => SIGNUP_TIMES.has(column) ? `${ms(column)} AS ${column}`
  : column === 'activation_id' ? 'activation_id::text AS activation_id' : column).join(', ');

function signupValues(row) {
  const columns = Object.keys(row);
  if (!columns.length || columns.some(column => !SIGNUP_WRITABLE.has(column))) throw failure('IDENTITY_TX_ABORTED');
  return { columns, values: columns.map(column => row[column]),
    cast: (column, n) => (SIGNUP_TIMES.has(column) ? `to_timestamp($${n}::float8 / 1000)`
      : column === 'activation_id' ? `$${n}::uuid` : `$${n}`) };
}

function mapDelivery(row) {
  return row && { id: row.id, kind: row.kind, userId: row.user_id, signupId: row.signup_id, subjectRef: row.subject_ref,
    expiresAt: row.expires_at, state: row.state, attempts: row.attempt_count, claimId: row.claim_id,
    claimUntil: row.claim_until, secret: { ciphertext: row.secret_ciphertext, nonce: row.secret_nonce,
      keyVersion: row.secret_key_version } };
}
const DELIVERY_COLUMNS = `id, kind, user_id, signup_id, subject_ref, expires_at, state, attempt_count, claim_id, claim_until,
  secret_ciphertext, secret_nonce, secret_key_version`;
const DELIVERY_FIELDS = { state: 'state', claimId: 'claim_id', claimUntil: 'claim_until', attempts: 'attempt_count',
  errorCode: 'last_error_code', availableAt: 'available_at', sentAt: 'sent_at' };

// One deadline and one attempt counter per port command (§3.2). P3/P4 retry through retryIdentityCommand, so each of
// their transactions runs once (maxAttempts: 1) on what is left of the command's deadline.
const commandBudget = new AsyncLocalStorage();
const MAX_COMMAND_ATTEMPTS = 3;

// Opens the command context of one port call: its seal target, its deadline and its attempt counter.
function inCommand({ seal = false, user = null, timeoutMs = 5000 } = {}, start) {
  return commandBudget.run({ attempts: 0, seal, user, timeoutMs, deadlineAt: performance.now() + timeoutMs },
    () => Promise.resolve().then(start));
}

function attemptOptions(commandOptions) {
  const context = commandBudget.getStore();
  if (!context) return { ...commandOptions, maxAttempts: 1 };
  context.attempts += 1;
  if (context.attempts > MAX_COMMAND_ATTEMPTS) throw failure('IDENTITY_TX_UNAVAILABLE');
  const remaining = Math.floor(context.deadlineAt - performance.now());
  if (remaining < 1) throw failure('IDENTITY_TX_TIMEOUT');
  return { ...commandOptions, maxAttempts: 1, timeoutMs: Math.min(context.timeoutMs, remaining) };
}

// P3 ↔ P5 (§3.3): P3 receives a flow with synchronous assertCurrent/assertDeliverable; P5 decides with
// assertActive(claim, evidence). The evidence comes from PostgreSQL only: the epoch of the live guard holder, the
// user's generation, the live session, the provider subject and the visibility of the last bump in the start snapshot.
const GUARD_EPOCH = `SELECT substring(a.application_name from '^beatgaler-single-cloud-guard:([0-9a-f]{32})$') AS epoch
  FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
  WHERE NOT pg_is_in_recovery() AND l.locktype = 'advisory'
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid = (x'42475343'::bigint)::oid AND l.objid = (x'4c4f5544'::bigint)::oid
    AND l.objsubid = 1 AND l.mode = 'ExclusiveLock' AND l.granted
    AND a.application_name LIKE 'beatgaler-single-cloud-guard:%'`;

async function readFlowEvidence(query, claim, userId) {
  await query('SELECT pg_stat_clear_snapshot()');
  const epochs = (await query(GUARD_EPOCH)).rows.map(row => row.epoch).filter(Boolean);
  const evidence = { epoch: epochs.length === 1 ? epochs[0] : null, userId: null, g: null, sessionHash: null,
    providerSubject: null, snapshotVisible: false };
  if (typeof userId !== 'string' || !userId) return evidence;
  const row = (await query(`SELECT u.id, u.auth_generation::text AS g,
      (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = u.id AND p.provider = $2) AS subject,
      (SELECT s.session_key_hash FROM auth_sessions s WHERE s.user_id = u.id AND s.session_key_hash = $3
        AND s.expires_at > statement_timestamp()) AS session,
      ($4::text IS NOT NULL AND (u.auth_bump_xid IS NULL OR pg_visible_in_snapshot(u.auth_bump_xid, $4::pg_snapshot)))
        AS visible
    FROM users u WHERE u.id = $1 AND NOT EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id)`,
  [userId, claim.provider, claim.expected?.sessionHash ?? null, claim.snapshot ?? null])).rows[0];
  if (!row) return evidence;
  return { ...evidence, userId: row.id, g: row.g, sessionHash: row.session, providerSubject: row.subject,
    snapshotVisible: row.visible === true };
}

// Builds the P3 flow for a P5 claim. `user` names whose row the evidence reads (the candidate once P5 verified it).
function createOAuthFlow({ flows, claim, clientKind = 'web', registrationOpen = false, user = () => null }) {
  if (!claim || typeof claim.flowId !== 'string') throw failure('OAUTH_FLOW_INVALID');
  let evidence = null;
  const check = admit => {
    if (!evidence || flows.assertActive(claim, evidence, { admit }) !== true) throw failure('OAUTH_FLOW_INVALID');
  };
  const flow = Object.freeze({
    id: claim.flowId, provider: claim.provider, purpose: claim.purpose, installationId: claim.installationId,
    clientKind, registrationOpen, authorityEpoch: claim.epoch, startSnapshot: claim.snapshot ?? undefined,
    userId: claim.expected?.userId ?? null, generation: claim.expected?.g ?? null,
    sessionHash: claim.expected?.sessionHash ?? null,
    assertCurrent: () => check(false),
    assertDeliverable: () => check(true),
  });
  return { flow, async refresh(query, value) {
    evidence = await readFlowEvidence(query, claim, value?.userId ?? user() ?? claim.expected?.userId ?? null);
    return evidence;
  } };
}

async function hasSession(tx, { userId, sessionHash, installationId }) {
  const { rowCount } = await tx.query(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = $1 AND s.session_key_hash = $2 AND s.expires_at > statement_timestamp() AND ${LIVE_USER}
      AND ($3::text IS NULL OR (s.installation_id = $3 AND EXISTS (SELECT 1 FROM account_installations i
        WHERE i.installation_id = $3 AND i.user_id = s.user_id)))`, [userId, sessionHash, installationId ?? null]);
  return rowCount === 1;
}

function revokeCapabilities(tx, userId, reason) {
  return tx.query(`UPDATE direct_capabilities SET status = 'REVOKED', revoked_at = statement_timestamp(), revoke_reason = $2
    WHERE user_id = $1 AND status IN ('ACTIVE', 'AUTHORIZED')`, [userId, reason]);
}

// The store of P3 and P4. `tx` null means a detached autocommit read (never an authorization).
function createAccountStore({ pool, transactions, commandOptions = {} }) {
  const q = tx => (tx ? tx.query : (sql, values) => pool.query(sql, values));
  const one = async (tx, sql, values) => (await q(tx)(sql, values)).rows[0] ?? null;
  const userShape = `jsonb_build_object('id', u.id, 'username', u.username, 'usernameSource', u.username_source,
    'email', lower(btrim(u.email)), 'generation', u.auth_generation::text, 'provisionalId', u.provisional_id,
    'deleted', EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id),
    'xSubject', (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = u.id AND p.provider = 'x'))`;
  // A vault is ready for a provisional when it is the only claim on its chat and nothing has used the account yet.
  const vaultUse = user => `EXISTS (SELECT 1 FROM vaults vv WHERE vv.user_id = ${user}) AND (
    EXISTS (SELECT 1 FROM vault_creations c JOIN vaults vv ON vv.user_id = ${user}
      WHERE c.created_chat_id = vv.telegram_chat_id AND c.user_id <> ${user})
    OR EXISTS (SELECT 1 FROM catalog_libraries x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM library_beats x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM entitlements x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM billing_customers x WHERE x.user_id = ${user})
    OR EXISTS (SELECT 1 FROM billing_checkout_requests x WHERE x.user_id = ${user}))`;

  async function installation(tx, installationId, lock) {
    if (!installationId) return null;
    if (lock) await tx.query('SELECT 1 FROM account_installations WHERE installation_id = $1 FOR NO KEY UPDATE', [installationId]);
    const row = await one(tx, `SELECT installation_id, user_id, reserved_by AS token, ${ms('reserved_until')} AS until
      FROM account_installations WHERE installation_id = $1`, [installationId]);
    return row && { ...row, userId: row.user_id };
  }

  async function nameOwner(tx, name) {
    const row = await one(tx, `SELECT ${userShape} AS owner FROM users u WHERE lower(u.username) = lower($1)`, [name]);
    return row?.owner ?? null;
  }

  return {
    hasSession,
    // P3 runs without a witness of its own: its result names the user and, when it issues or associates one, the session
    // (ev). FINAL delivery writes nothing, so no seal. P4 brings its own witness.
    async run(work, { beforeCommit = null, witness = null } = {}) {
      const options = attemptOptions(commandOptions);
      const context = commandBudget.getStore();
      // An OAuth flow (P5 claim) re-reads its evidence in PostgreSQL at the start of the attempt and after the work, so
      // the synchronous beforeCommit compares the claim with what this transaction sees, never with the claim itself.
      const oauth = context?.oauth;
      const body = oauth ? async tx => {
        await oauth.refresh(tx.query, null);
        const value = await work(tx);
        await oauth.refresh(tx.query, value);
        return value;
      } : work;
      if (witness) {
        return transactions.run(async tx => {
          const value = await body(tx);
          beforeCommit?.();
          return value;
        }, { ...options, witness });
      }
      // Seal (§2.3, §4.2) only when the port asked for it: FINAL delivery and reads write nothing.
      return createSealedCommand(transactions, options)({ user: value => value?.userId ?? context?.user ?? null,
        seal: context?.seal === true, beforeCommit,
        evidence: (tx, value) => (value?.sessionHash ? hasSession(tx, value) : false) }, body);
    },
    async now(tx) {
      return Number((await one(tx, NOW_MS)).now);
    },
    async readCandidate({ provider, subject, provisionalId, targetId }) {
      const row = await one(null, `SELECT u.id AS "userId", u.auth_generation::text AS generation,
          EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id) AS deleted
        FROM users u WHERE CASE WHEN $4::text IS NOT NULL THEN u.id = $4
          ELSE u.id = COALESCE((SELECT p.user_id FROM provider_identities p WHERE p.provider = $1 AND p.provider_subject = $2),
            (SELECT x.id FROM users x WHERE x.provisional_id = $3)) END`, [provider, subject, provisionalId, targetId]);
      return row;
    },
    // One statement: the whole ownership set, so a re-read after the locks compares like with like.
    async readProviderSet(tx, { provider, subject, provisionalId, targetId, email, name }) {
      return (await tx.query(`SELECT
        (SELECT ${userShape} FROM users u WHERE u.id = $4) AS target,
        (SELECT jsonb_build_object('id', p.user_id) FROM provider_identities p WHERE p.provider = $1 AND p.provider_subject = $2) AS owner,
        (SELECT ${userShape} FROM users u WHERE $6::text IS NOT NULL AND lower(u.username) = lower($6)) AS "nameOwner",
        (SELECT jsonb_build_object('id', u.id) FROM users u WHERE $5::text IS NOT NULL AND lower(btrim(u.email)) = $5
          ORDER BY u.id LIMIT 1) AS "emailOwner",
        (SELECT ${userShape} FROM users u WHERE u.provisional_id = $3) AS provisional,
        (SELECT p.provider_subject FROM provider_identities p WHERE p.user_id = $4 AND p.provider = $1) AS "targetSubject",
        ($5::text IS NOT NULL AND EXISTS (SELECT 1 FROM pending_signups s WHERE s.email_normalized = $5
          AND s.archived_at IS NULL AND s.status NOT IN ('ACTIVE', 'EXPIRED', 'CANCELLED'))) AS "pendingSignup",
        (EXISTS (SELECT 1 FROM vaults vv WHERE vv.user_id = $4) AND NOT (${vaultUse('$4')})) AS "vaultReady",
        COALESCE((SELECT ${vaultUse('u.id')} FROM users u WHERE u.provisional_id = $3), false) AS "vaultConflict"`,
      [provider, subject, provisionalId, targetId ?? null, email ?? null, name ?? null])).rows[0];
    },
    nameOwner,
    lockInstallation: (tx, installationId) => installation(tx, installationId, true),
    async insertProvisional(tx, user) {
      const provisionalId = user.provisionalId ?? user.provisional_id;
      requireRowCount(await tx.query(`INSERT INTO users (id, provisional_id, created_at, updated_at)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp())`, [user.id, provisionalId]), 1);
      return { id: user.id, provisionalId, generation: '1', deleted: false };
    },
    async renewReservation(tx, { flow, userId }) {
      await tx.query(`UPDATE account_installations SET reserved_until = clock_timestamp() + interval '1 millisecond' * $3
        WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2 AND reserved_until > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM account_installations o WHERE o.installation_id = $1 AND o.user_id = $4)`,
      [flow.installationId, `oauth:${flow.id}`, OAUTH_RESERVATION_MS, userId]);
    },
    async writeName(tx, userId, username, source) {
      requireRowCount(await tx.query(`UPDATE users SET username = $2, username_source = $3, updated_at = statement_timestamp()
        WHERE id = $1`, [userId, username, source]), 1);
    },
    async completeIdentity(tx, userId, { email, username, usernameSource, clearProvisional }) {
      requireRowCount(await tx.query(`UPDATE users SET email = COALESCE($2, email), username = COALESCE($3, username),
        username_source = COALESCE($4, username_source),
        provisional_id = CASE WHEN $5 THEN NULL ELSE provisional_id END, updated_at = statement_timestamp() WHERE id = $1`,
      [userId, email, username, usernameSource, clearProvisional === true]), 1);
    },
    async clearEmailProofs(tx, userId) {
      await tx.query("DELETE FROM account_tokens WHERE user_id = $1 AND kind IN ('password_reset', 'email_verification')",
        [userId]);
    },
    async writeProvider(tx, { userId, provider, subject, profile, tokenExpiresAt }) {
      requireRowCount(await tx.query(`INSERT INTO provider_identities (id, user_id, provider, provider_subject, profile,
          token_expires_at, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, statement_timestamp(), statement_timestamp())
        ON CONFLICT (provider, provider_subject) DO UPDATE SET profile = EXCLUDED.profile,
          token_expires_at = EXCLUDED.token_expires_at, updated_at = statement_timestamp()
        WHERE provider_identities.user_id = EXCLUDED.user_id`, [deterministicId('prv', userId, provider, subject), userId,
        provider, subject, JSON.stringify(pgJson(profile, { max: 4096, field: 'provider.profile' })),
        tokenExpiresAt == null ? null : new Date(tokenExpiresAt)]), 1);
    },
    async removeProvider(tx, { userId, provider, subject }) {
      requireRowCount(await tx.query(`DELETE FROM provider_identities WHERE user_id = $1 AND provider = $2
        AND provider_subject = $3`, [userId, provider, subject]), 1);
    },
    async bindInstallation(tx, { installationId, userId, token }) {
      const { rowCount } = await tx.query(`UPDATE account_installations SET user_id = $2, linked_at = statement_timestamp(),
          reserved_by = NULL, reserved_until = NULL
        WHERE installation_id = $1 AND (user_id = $2 OR (user_id IS NULL AND reserved_by = $3))`,
      [installationId, userId, token ?? '']);
      if (rowCount !== 1) throw failure('INSTALLATION_RESERVATION_LOST');
    },
    async associateSession(tx, { userId, sessionHash, installationId }) {
      const { rowCount } = await tx.query(`UPDATE auth_sessions SET installation_id = $3, last_seen_at = statement_timestamp()
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
      [userId, sessionHash, installationId]);
      if (rowCount !== 1) throw failure('SESSION_INVALID');
    },
    async insertSession(tx, { userId, sessionHash, installationId = null, expiresAt = null, clientKind = 'web' }) {
      if (!HASH.test(String(sessionHash))) throw failure('IDENTITY_INPUT_INVALID');
      requireRowCount(await tx.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at,
          installation_id, client_kind, last_seen_at)
        VALUES ($1, $2, statement_timestamp(), COALESCE(to_timestamp($3::float8 / 1000),
          statement_timestamp() + interval '1 millisecond' * $4), $5, $6, statement_timestamp())`,
      [sessionHash, userId, expiresAt, SESSION_TTL_MS, installationId, clientKind]), 1);
    },
    async generation(tx, userId) {
      return (await one(tx, 'SELECT auth_generation::text AS generation FROM users WHERE id = $1', [userId]))?.generation;
    },
    async readDisconnectSet(tx, userId, provider) {
      return (await tx.query(`SELECT p.provider_subject AS subject, u.username, u.username_source AS "usernameSource",
          EXISTS (SELECT 1 FROM provider_identities o WHERE o.user_id = u.id AND o.provider <> $2) AS "otherProvider",
          u.password_hash IS NOT NULL AS "passwordUsable", ver.email_hash AS "emailHash", lower(btrim(u.email)) AS email,
          ${UNIQUE_EMAIL} AS "uniqueEmail"
        FROM users u LEFT JOIN provider_identities p ON p.user_id = u.id AND p.provider = $2
        LEFT JOIN user_email_verifications ver ON ver.user_id = u.id WHERE u.id = $1`, [userId, provider])).rows
        .map(({ emailHash, email, uniqueEmail, ...row }) => ({ ...row,
          emailVerified: Boolean(email && uniqueEmail && emailHash === sha256String(email)) }))[0] ?? null;
    },

    // P4 (identity-signups): rows in database milliseconds.
    readSignup: (tx, id) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups WHERE id = $1`, [id]),
    readSignupByEmail: (tx, email) => one(tx, `SELECT ${SIGNUP_SELECT} FROM pending_signups
      WHERE email_normalized = $1 AND archived_at IS NULL`, [email]),
    async lockSignup(tx, id) {
      await tx.query('SELECT 1 FROM pending_signups WHERE id = $1 FOR UPDATE', [id]);
    },
    async updateSignup(tx, id, patch) {
      const { columns, values, cast } = signupValues(patch);
      requireRowCount(await tx.query(`UPDATE pending_signups SET ${columns.map((column, i) => `${column} = ${cast(column, i + 2)}`)
        .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...values]), 1);
    },
    async insertSignup(tx, row) {
      const { columns, values, cast } = signupValues(row);
      requireRowCount(await tx.query(`INSERT INTO pending_signups (${columns.join(', ')}, created_at, updated_at)
        VALUES (${columns.map((column, i) => cast(column, i + 1)).join(', ')}, statement_timestamp(), statement_timestamp())`,
      values), 1);
    },
    async emailOwner(tx, email) {
      return one(tx, 'SELECT id FROM users WHERE lower(btrim(email)) = $1 ORDER BY id LIMIT 1', [email]);
    },
    async readEvidence(tx, { signupId, userId, installationId }) {
      const row = await one(tx, `SELECT
        (SELECT to_jsonb(x) FROM (SELECT id, provisional_id, email, username, username_source, password_hash, password_salt,
          password_hash_algorithm FROM users WHERE id = $2) x) AS "user",
        EXISTS (SELECT 1 FROM account_tombstones WHERE user_id = $2) AS tombstone,
        (SELECT jsonb_build_object('user_id', v.user_id, 'telegram_chat_id', v.telegram_chat_id, 'exclusive',
          NOT EXISTS (SELECT 1 FROM vault_creations c WHERE c.created_chat_id = v.telegram_chat_id AND c.user_id <> v.user_id),
          'used', ${vaultUse('$2')}) FROM vaults v WHERE v.user_id = $2) AS vault,
        (SELECT jsonb_build_object('user_id', c.user_id, 'attempt_id', c.attempt_id, 'telegram_chat_id', c.created_chat_id)
          FROM vault_creations c WHERE c.user_id = $2) AS attempt,
        (SELECT jsonb_build_object('installation_id', i.installation_id, 'user_id', i.user_id, 'token', i.reserved_by)
          FROM account_installations i WHERE i.installation_id = $3) AS installation,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('step', l.step, 'state', l.state, 'attempt_count', l.attempt_count,
          'started_at', l.started_at, 'completed_at', l.completed_at, 'last_error_code', l.last_error_code,
          'idempotency_key', l.idempotency_key, 'external_ref', l.external_ref) ORDER BY l.step)
          FROM auth_provisioning_ledger l WHERE l.signup_id = $1), '[]'::jsonb) AS ledger,
        (EXISTS (SELECT 1 FROM auth_sessions WHERE user_id = $2) OR EXISTS (SELECT 1 FROM provider_identities WHERE user_id = $2)
          OR EXISTS (SELECT 1 FROM account_tokens WHERE user_id = $2)) AS "otherEffects"`,
      [signupId, userId, installationId ?? null]);
      return { ...row, user: row.user ?? null, vault: row.vault ?? null, attempt: row.attempt ?? null,
        installation: row.installation ?? null };
    },
    async codeFailures(tx, { scope, email, windowMs }) {
      const row = await one(tx, `SELECT request_count FROM auth_rate_limit_buckets WHERE scope = $1 AND key_hash = $2
        AND window_started_at > clock_timestamp() - interval '1 millisecond' * $3`, [scope, sha256String(email), windowMs]);
      return Number(row?.request_count ?? 0);
    },
    // The durable bucket of auth-durable-abuse-controls, inside the command and on the PostgreSQL clock.
    async consumeCodeFailure(tx, { scope, email, limit, windowMs }) {
      const window = "interval '1 millisecond' * $3";
      const reset = `auth_rate_limit_buckets.window_started_at <= clock_timestamp() - ${window}`;
      const row = await one(tx, `INSERT INTO auth_rate_limit_buckets AS b (scope, key_hash, window_started_at, request_count,
          expires_at, updated_at)
        VALUES ($1, $2, clock_timestamp(), 1, clock_timestamp() + ${window}, clock_timestamp())
        ON CONFLICT (scope, key_hash) DO UPDATE SET
          window_started_at = CASE WHEN ${reset} THEN clock_timestamp() ELSE b.window_started_at END,
          request_count = CASE WHEN ${reset} THEN 1 ELSE b.request_count + 1 END,
          expires_at = CASE WHEN ${reset} THEN clock_timestamp() + ${window} ELSE b.window_started_at + ${window} END,
          updated_at = clock_timestamp()
        RETURNING request_count`, [scope, sha256String(email), windowMs]);
      return { allowed: Number(row.request_count) <= limit };
    },
    async reserveInstallation(tx, { installationId, token, until }) {
      requireRowCount(await tx.query(`INSERT INTO account_installations AS i (installation_id, reserved_by, reserved_until)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (installation_id) DO UPDATE SET reserved_by = EXCLUDED.reserved_by,
          reserved_until = EXCLUDED.reserved_until WHERE i.user_id IS NULL`, [installationId, token, until]), 1);
    },
    async releaseReservation(tx, installationId, token) {
      await tx.query('DELETE FROM account_installations WHERE installation_id = $1 AND user_id IS NULL AND reserved_by = $2',
        [installationId, token]);
    },
    async finishUser(tx, { userId, username, email, hash, salt }) {
      requireRowCount(await tx.query(`UPDATE users SET username = $2, username_source = 'beatgaler', email = $3,
          password_hash = $4, password_salt = $5, password_hash_algorithm = $6, provisional_id = NULL,
          updated_at = statement_timestamp()
        WHERE id = $1 AND provisional_id IS NOT NULL`, [userId, username, email, hash, salt, PASSWORD_HASH_ALGORITHM]), 1);
    },
    async writeVerification(tx, { userId, emailHash, verifiedAt }) {
      requireRowCount(await tx.query(`INSERT INTO user_email_verifications (user_id, email_hash, verified_at)
        VALUES ($1, $2, to_timestamp($3::float8 / 1000))
        ON CONFLICT (user_id) DO UPDATE SET email_hash = EXCLUDED.email_hash, verified_at = EXCLUDED.verified_at`,
      [userId, emailHash, verifiedAt]), 1);
    },
    async stampFailure(tx, userId) {
      requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1', [userId, tx.commandId]), 1);
    },
  };
}

// Module codes stay inside; the port answers with the contract names of §10. The current codes of installation, signup,
// email change and provider (INSTALLATION_*, SIGNUP_*, EMAIL_CHANGE_*, OAUTH_*, GOOGLE_*, PROVIDER_*) pass unchanged.
const CONTRACT_CODES = Object.freeze({
  IDENTITY_PROOF_INVALID: 'ACCOUNT_PROOF_STALE', // stale G or S-bound proof; HTTP keeps each route's credential rejection
  EMAIL_VERIFICATION_REQUIRED: 'PASSWORD_VERIFIED_EMAIL_REQUIRED',
  SIGNUP_ACTIVATION_INVALID: 'SIGNUP_CONCESSION_LOST',
  '40P01': 'IDENTITY_TX_UNAVAILABLE', '40001': 'IDENTITY_TX_UNAVAILABLE', '55P03': 'IDENTITY_TX_UNAVAILABLE',
  '57014': 'IDENTITY_TX_UNAVAILABLE', // §15.2: only the executor's own statement_timeout can cancel these statements
  IDENTITY_SET_CHANGED: 'IDENTITY_TX_UNAVAILABLE',
});
// 23505 → IDENTITY_CONFLICT with the field of the natural key (§2 rule 3 and §10).
const CONFLICT_FIELDS = [[/email/, 'email'], [/username|name/, 'name'], [/provider/, 'provider']];

async function contractError(error, permitElsewhere) {
  const code = error?.code;
  let next = CONTRACT_CODES[code] ?? code;
  let field;
  if (code === 'REAUTH_REQUIRED' && await permitElsewhere().catch(() => false) === true) next = 'REAUTH_SCOPE_DENIED';
  else if (code === '23505') {
    next = 'IDENTITY_CONFLICT';
    field = CONFLICT_FIELDS.find(([pattern]) => pattern.test(String(error.constraint ?? '')))?.[1];
  } else if (typeof next !== 'string' || !next || SQLSTATE.test(next)) next = 'SESSION_AUTHORITY_UNAVAILABLE';
  const translated = failure(next);
  if (field) translated.field = field;
  // The executor wraps work errors (cause = the module error): keep the module's retry hint.
  const retryAfterMs = error?.retryAfterMs ?? (error?.cause?.code === code ? error.cause.retryAfterMs : undefined);
  if (retryAfterMs !== undefined) translated.retryAfterMs = retryAfterMs;
  throw translated;
}

function createPostgresAccounts({ pool, transactions, keyring: keyringConfig, signupPepper, commandOptions = {},
  derivePassword = hashPassword, staleMs, resetTtlMs = 15 * 60_000, verificationTtlMs = 24 * 60 * 60_000,
  emailChangeTtlMs = 15 * 60_000, reauthTtlMs, alert = () => {}, now = Date.now }) {
  const keyring = normalizeSecretKeyring(keyringConfig);
  const store = createAccountStore({ pool, transactions, commandOptions });
  const sealed = createSealedCommand(transactions, commandOptions);
  const read = async work => {
    try {
      return await work((sql, values) => pool.query(sql, values));
    } catch (error) {
      if (error?.code && !SQLSTATE.test(error.code)) throw error;
      throw failure('SESSION_AUTHORITY_UNAVAILABLE');
    }
  };
  const prepareDelivery = createDeliveryPreparer({ createId: () => `dlv_${randomUUID()}`,
    encrypt: (text, { aad }) => encryptSecretForStorage(text, { key: keyring.encryptKey,
      keyVersion: keyring.activeKeyVersion, aad }) });
  const decrypt = (secret, { aad }) => JSON.parse(decryptSecretFromStorage({ ciphertext: Buffer.from(secret.ciphertext, 'base64'),
    nonce: Buffer.from(secret.nonce, 'base64'), keyVersion: Number(secret.keyVersion) }, { resolveKey: keyring.resolveKey, aad }));

  async function enqueue(tx, delivery) {
    requireRowCount(await tx.query(`INSERT INTO auth_delivery_outbox (id, idempotency_key, signup_id, user_id, kind,
        subject_ref, destination_hash, public_payload, secret_ciphertext, secret_nonce, secret_key_version, state, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, 'PENDING', $12)`, [delivery.id,
      `${delivery.kind}:${delivery.subjectRef ?? delivery.id}`, delivery.signupId, delivery.userId, delivery.kind, delivery.subjectRef,
      delivery.destinationHash, JSON.stringify(pgJson(delivery.publicPayload, { max: 1024, field: 'delivery.public' })),
      delivery.secret.ciphertext, delivery.secret.nonce, delivery.secret.keyVersion,
      delivery.expiresAt == null ? null : new Date(delivery.expiresAt)]), 1);
    return { id: delivery.id };
  }
  async function cancelDeliveries(tx, { userId = null, signupId = null, kind = null, subjectRef = null }) {
    if ((userId == null) === (signupId == null)) throw failure('IDENTITY_TX_ABORTED');
    const { rowCount } = await tx.query(`UPDATE auth_delivery_outbox SET state = 'CANCELLED', claim_id = NULL,
        claim_until = NULL, updated_at = statement_timestamp()
      WHERE (CASE WHEN $1::text IS NOT NULL THEN user_id = $1 ELSE signup_id = $2 END)
        AND state IN ('PENDING', 'SENDING', 'RETRYABLE') AND ($3::text IS NULL OR kind = $3)
        AND ($4::text IS NULL OR subject_ref = $4)`, [userId, signupId, kind, subjectRef]);
    return rowCount;
  }
  // P2-A's prepareMail writes `to`; the delivery worker (P2-C, auth-delivery-worker) reads `email`. FASE2 aligns P2-A.
  function prepareMail({ kind, userId, subjectRef, email, token, expiresAt }) {
    return prepareDelivery({ kind, userId, subjectRef, destinationHash: sha256String(email), expiresAt,
      secretPayload: token === undefined ? { email } : { email, token } });
  }

  const accountAuth = auth.createIdentityAccountAuth({ prepareDelivery, enqueue, cancelDeliveries,
    lockEmail: (tx, email) => lockIdentityKeys(tx, [emailKey(email)]) });
  const bump = (tx, userId, consumeProof) => accountAuth.bump(tx, userId, consumeProof);
  const mfa = createIdentityAccountMfa({ bump, keyring, reauthTtlMs, derivePassword });
  const providers = createIdentityAccountProviders({ store, bump });
  const signups = createIdentitySignups({ store, prepareDelivery, enqueue, cancelDeliveries, bump, pepper: signupPepper,
    derivePassword, staleMs });
  const processor = createDeliveryProcessor({ decrypt, signupPepper, createClaimId: randomUUID, alert,
    send: () => { throw failure('IDENTITY_TX_ABORTED'); },
    store: {
      transact: work => transactions.run(work, commandOptions),
      now: store.now,
      async lockNext(tx) {
        return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox
          WHERE (state IN ('PENDING', 'RETRYABLE') AND available_at <= clock_timestamp())
            OR (state = 'SENDING' AND (claim_until IS NULL OR claim_until <= clock_timestamp()))
          ORDER BY available_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0]);
      },
      async lockById(tx, id) {
        return mapDelivery((await tx.query(`SELECT ${DELIVERY_COLUMNS} FROM auth_delivery_outbox WHERE id = $1 FOR UPDATE`,
          [id])).rows[0]);
      },
      async update(tx, id, fields) {
        const entries = Object.entries(fields).map(([key, value]) => {
          if (!DELIVERY_FIELDS[key]) throw failure('IDENTITY_TX_ABORTED');
          return [DELIVERY_FIELDS[key], typeof value === 'number' && key !== 'attempts' ? new Date(value) : value];
        });
        requireRowCount(await tx.query(`UPDATE auth_delivery_outbox SET ${entries.map(([column], i) => `${column} = $${i + 2}`)
          .join(', ')}, updated_at = statement_timestamp() WHERE id = $1`, [id, ...entries.map(([, value]) => value)]), 1);
      },
      async readCurrent(tx, row) {
        const now = await store.now(tx);
        if (row.kind === 'signup_verification') {
          const current = (await tx.query(`SELECT id AS "signupId", status, email_normalized AS email, expires_at AS "expiresAt",
              challenge_expires_at AS "challengeExpiresAt", link_token_hash AS "linkHash", manual_code_hash AS "codeHash",
              false AS deleted FROM pending_signups WHERE id = $1 AND archived_at IS NULL`, [row.signupId])).rows[0] ?? null;
          return { current, now };
        }
        const { rows: [current = null] } = await tx.query(`SELECT u.id AS "userId", lower(btrim(u.email)) AS "accountEmail",
            EXISTS (SELECT 1 FROM account_tombstones t WHERE t.user_id = u.id) AS deleted,
            t.token_hash AS "tokenRef", t.expires_at AS "tokenExpiresAt",
            c.request_id AS "changeRef", c.expires_at AS "changeExpiresAt", c.state AS "changeState", c.new_email AS "changeEmail"
          FROM users u LEFT JOIN account_tokens t ON t.user_id = u.id AND t.token_hash = $2 AND t.kind = $3
          LEFT JOIN auth_email_changes c ON c.user_id = u.id AND c.request_id = $2
          WHERE u.id = $1 AND u.provisional_id IS NULL`, [row.userId, row.subjectRef, row.kind]);
        if (!current) return { current: null, now };
        const base = { userId: current.userId, deleted: current.deleted, accountEmail: current.accountEmail };
        if (row.kind === 'email_change_confirmation') {
          return { now, current: { ...base, subjectRef: current.changeRef, expiresAt: current.changeExpiresAt,
            status: current.changeState, email: current.changeEmail } };
        }
        return { now, current: { ...base, subjectRef: current.tokenRef, expiresAt: current.tokenExpiresAt,
          consumed: current.tokenRef === null, email: current.accountEmail } };
      },
      async markSignupSent({ signupId, proof }) {
        await pool.query(`UPDATE pending_signups SET status = 'CODE_SENT', last_sent_at = clock_timestamp(),
            updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'DELIVERY_PENDING' AND link_token_hash = $2 AND manual_code_hash = $3`,
        [signupId, proof?.linkHash, proof?.codeHash]);
      },
    },
  });

  async function permitElsewhere(actor) {
    if (!actor?.permitHash) return false;
    const { rowCount } = await pool.query(`SELECT 1 FROM account_tokens WHERE user_id = $1 AND token_hash = $2
      AND kind = 'reauth' AND session_key_hash <> $3 AND consumed_at IS NULL AND expires_at > statement_timestamp()`,
    [actor.userId, actor.permitHash, actor.sessionHash]);
    return rowCount === 1;
  }
  // Each port call is one command: one deadline and at most 3 transactions, shared by the retries of P3/P4 (§3.2).
  // `seal` and `user` tell store.run which user carries the seal when the module's result does not name one.
  const guard = (actor, start, options) => inCommand({ timeoutMs: commandOptions.timeoutMs, ...options }, start)
    .catch(error => contractError(error, () => permitElsewhere(actor)));
  // A sealed account command on the actor's (or target's) user.
  const command = (userId, options, work, actor = null) => guard(actor, () => (async () => {
    if (typeof userId !== 'string' || !userId) throw failure('SESSION_INVALID');
    return sealed({ user: userId, ...options }, work);
  })());
  // Saved rejections (counter, EXPIRED, FAILED, CONFLICT) commit first and are thrown after the COMMIT.
  const settle = value => {
    if (value?.code) throw Object.assign(failure(value.code), value.retryAfterMs ? { retryAfterMs: value.retryAfterMs } : {});
    if (value && typeof value === 'object' && 'evidence' in value) {
      const { evidence, ...rest } = value;
      return rest;
    }
    return value;
  };
  const exists = (sql, values) => async tx => (await tx.query(sql, values)).rowCount === 1;
  const changeEvidence = (userId, requestId) => async (tx, value) => {
    const evidence = value?.evidence;
    if (evidence) {
      return (await tx.query(`SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2 AND token_hash = $3
        AND state = $4${'attempts' in evidence ? ' AND attempt_count = $5' : ''}`, [userId, evidence.requestId,
        evidence.tokenHash, evidence.state ?? 'CONFIRMED', ...('attempts' in evidence ? [evidence.attempts] : [])]))
        .rowCount === 1;
    }
    return exists('SELECT 1 FROM auth_email_changes WHERE user_id = $1 AND request_id = $2', [userId, requestId])(tx);
  };
  const codesEvidence = userId => async (tx, value) => {
    const { rows } = await tx.query('SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1 ORDER BY code_hash', [userId]);
    return Array.isArray(value?.recovery_codes) && rows.length === value.recovery_codes.length &&
      rows.map(row => row.code_hash).join() === value.recovery_codes.map(sha256String).sort().join();
  };
  function withFlow(method, { oauth, ...input } = {}, options) {
    return guard(null, async () => {
      if (!oauth?.flow || typeof oauth.refresh !== 'function') throw failure('OAUTH_FLOW_INVALID');
      commandBudget.getStore().oauth = oauth;
      await oauth.refresh((sql, values) => pool.query(sql, values), input.candidate ?? null);
      return providers[method]({ ...input, flow: oauth.flow });
    }, options);
  }
  const newToken = prefix => `${prefix}_${randomBytes(32).toString('base64url')}`;
  const noticeOf = noticeId => noticeId ?? `ntc_${randomUUID()}`;

  async function lockActor(tx, actor) {
    if (!await auth.lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
    return auth.requireSession(tx, actor);
  }

  async function requestToken(kind, { actor = null, email, noticeId }, ttlMs) {
    const candidate = await read(query => auth.emailCandidate(query, pgText(email, { max: 254, field: 'email' })));
    if (!candidate || (actor && actor.userId !== candidate.userId)) return { queued: false };
    const token = newToken(kind === 'password_reset' ? 'prt' : 'evt');
    const tokenHash = sha256String(token);
    const delivery = prepareMail({ kind, userId: candidate.userId, subjectRef: tokenHash, email: candidate.email, token,
      expiresAt: new Date(now() + ttlMs) });
    const result = await command(candidate.userId, {
      evidence: exists('SELECT 1 FROM account_tokens WHERE token_hash = $1', [tokenHash]),
    }, tx => accountAuth.requestToken(tx, { actor, userId: candidate.userId, email: candidate.email, kind, tokenHash, delivery,
      noticeId: noticeOf(noticeId) }), actor);
    return { queued: result !== null };
  }

  async function tokenOwner(kind, token) {
    const tokenHash = sha256String(pgText(token, { max: 512, field: 'token' }));
    const candidate = await read(query => auth.tokenCandidate(query, kind, tokenHash));
    if (!candidate) throw failure('ACCOUNT_TOKEN_INVALID');
    return { ...candidate, tokenHash };
  }

  async function pendingChange(actor) {
    const prior = await read(query => accountAuth.emailChangeCandidate(query, actor.userId));
    if (!prior) throw failure('EMAIL_CHANGE_NOT_PENDING');
    return prior;
  }

  const sessions = {
    resolve: sessionHash => read(async query => (await query(`SELECT s.user_id, s.expires_at, u.username, u.username_source,
        u.email, s.installation_id, i.linked_at AS installation_linked_at, v.telegram_chat_id AS vault_chat_id,
        v.title AS vault_title, v.created_at AS vault_created_at ${LIVE_SESSION} AND s.session_key_hash = $1`,
    [sessionHash])).rows[0] ?? null),
    list: userId => read(async query => (await query(`SELECT s.session_key_hash, s.created_at, s.expires_at,
        s.installation_id, COALESCE(s.last_seen_at, s.created_at) AS last_seen_at
      ${LIVE_SESSION} AND s.user_id = $1 ORDER BY s.created_at DESC, s.session_key_hash`, [userId])).rows),
    // `issue` exists only for a known proof (§1.3): password login, after the KDF and the second factor. Order (§2.1):
    // U NKU and G → installation → recovery code → session. The login links a free installation, renews its own link,
    // or turns its own reservation (token) into the link; another live owner keeps it (INSTALLATION_CONFLICT).
    issue({ userId, proof, installationId = null, reservationToken = null, clientKind = 'web' }) {
      const token = randomBytes(32).toString('base64url');
      const sessionHash = sha256String(token);
      return command(userId, { evidence: tx => hasSession(tx, { userId, sessionHash, installationId }) }, async tx => {
        if (proof?.userId !== userId || proof.kind !== 'password') throw failure('IDENTITY_PROOF_INVALID');
        if (!await auth.lockUser(tx, userId)) throw failure('IDENTITY_PROOF_INVALID');
        await auth.requireProof(tx, proof);
        if (installationId !== null) {
          await lockInstallationRow(tx.query, installationId);
          await bindInstallation(tx.query, { installationId, userId, token: reservationToken });
        }
        if (proof.recoveryHash) await auth.spendRecoveryCode(tx, userId, proof.recoveryHash);
        await store.insertSession(tx, { userId, sessionHash, installationId, clientKind });
        return token;
      });
    },
    // Actor and target (§2.1): another session needs a live actor; a logout ends its own hash if it is still there.
    revoke({ actor, target }) {
      return command(actor?.userId, {}, async tx => {
        if (!await auth.lockUser(tx, actor.userId)) throw failure('SESSION_INVALID');
        if (target !== actor.sessionHash) await auth.requireSession(tx, actor);
        const owned = await tx.query(`SELECT 1 FROM auth_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.user_id = $1 AND s.session_key_hash = $2 AND ${LIVE_USER}`, [actor.userId, target]);
        if (owned.rowCount !== 1) return 0;
        await accountAuth.endSession(tx, { userId: actor.userId, sessionHash: target, reason: 'session_revoke_one' });
        return 1;
      }, actor);
    },
    revokeAll({ actor }) {
      return command(actor?.userId, {}, async tx => {
        await lockActor(tx, actor);
        await bump(tx, actor.userId);
        const { rowCount } = await tx.query('DELETE FROM auth_sessions WHERE user_id = $1', [actor.userId]);
        await revokeCapabilities(tx, actor.userId, 'session_revoke_all');
        return rowCount;
      }, actor);
    },
  };

  const accounts = {
    loginCandidate: email => read(query => auth.loginCandidate(query, email)),
    profile: actor => read(async query => {
      const { rows } = await query(`SELECT u.id, u.username, u.username_source, u.email, ${ms('u.created_at')} AS created_at,
          u.password_hash IS NOT NULL AS has_password, ${UNIQUE_EMAIL} AS unique_email, ver.email_hash, ver.verified_at,
          EXISTS (SELECT 1 FROM mfa_factors m WHERE m.user_id = u.id AND m.enabled) AS mfa_enabled,
          (SELECT count(*)::int FROM mfa_recovery_codes c WHERE c.user_id = u.id) AS recovery_remaining,
          v.telegram_chat_id, v.title,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('provider', p.provider, 'id', p.provider_subject, 'profile', p.profile,
            'tokenExpiresAt', ${ms('p.token_expires_at')}) ORDER BY p.provider) FROM provider_identities p
            WHERE p.user_id = u.id), '[]'::jsonb) AS providers
        FROM auth_sessions s JOIN users u ON u.id = s.user_id
        LEFT JOIN vaults v ON v.user_id = s.user_id LEFT JOIN user_email_verifications ver ON ver.user_id = u.id
        WHERE s.expires_at > statement_timestamp() AND ${LIVE_USER} AND s.user_id = $1 AND s.session_key_hash = $2`,
      [actor?.userId, actor?.sessionHash]);
      if (rows.length !== 1) throw failure('SESSION_INVALID');
      const [row] = rows;
      const providers = {};
      for (const item of row.providers) {
        const profile = item.profile ?? {};
        providers[item.provider] = { id: item.id, email: profile.email ?? null, name: profile.name ?? null,
          username: profile.username ?? null, profileSyncedAt: profile.profileSyncedAt ?? null,
          tokenExpiresAt: item.tokenExpiresAt ?? null };
      }
      const verified = Boolean(row.email && row.unique_email && row.email_hash === sha256String(normalizeEmail(row.email)));
      return { user: { id: row.id, username: row.username, usernameSource: row.username_source, email: row.email,
        createdAt: row.created_at, hasPassword: row.has_password, mfaEnabled: row.mfa_enabled, providers },
      vault: row.telegram_chat_id == null ? null : { telegram_chat_id: row.telegram_chat_id, title: row.title },
      status: { email_verified: verified, email_verified_at: verified ? new Date(row.verified_at).toISOString() : null,
        mfa_recovery_remaining: row.recovery_remaining } };
    }),

    // OAuth methods take `oauth` (createOAuthFlow over a P5 claim), never a hand-made flow: every check of the flow
    // compares the claim with evidence read in PostgreSQL by this command.
    providerCandidate: input => withFlow('providerCandidate', input),
    // §2.3: prepare and complete carry their user in the result (seal; complete also ev = session + association).
    prepareProvider: input => withFlow('prepareProvider', input, { seal: true }),
    completeProvider: input => withFlow('completeProvider', input, { seal: true }),
    confirmProviderDelivery: input => withFlow('confirmProviderDelivery', input),
    disconnectProvider: ({ provider, actor, receiptId }) => guard(actor, () => providers.disconnect({ provider, actor,
      receiptId: noticeOf(receiptId) }), { seal: true, user: actor?.userId }),
    permitProviderLink: ({ actor, epoch }) => command(actor?.userId, {},
      tx => accountAuth.permitProviderLink(tx, actor, epoch), actor),

    changePassword: input => command(input?.actor?.userId, {
      evidence: tx => hasSession(tx, { userId: input.actor.userId, sessionHash: input.replacementHash }),
    }, tx => accountAuth.changePassword(tx, { ...input, noticeId: noticeOf(input.noticeId) }), input?.actor),
    requestReset: input => requestToken('password_reset', { ...input, actor: null }, resetTtlMs),
    async resetPassword({ token, password, noticeId }) {
      const owner = await tokenOwner('password_reset', token);
      return command(owner.userId, { evidence: exists(`SELECT 1 FROM users WHERE id = $1 AND password_hash = $2
        AND password_salt = $3`, [owner.userId, password?.hash, password?.salt]) },
      tx => accountAuth.resetPassword(tx, { userId: owner.userId, email: owner.email, tokenHash: owner.tokenHash, password,
        noticeId: noticeOf(noticeId) }));
    },
    requestVerification: input => requestToken('email_verification', input, verificationTtlMs),
    async verifyEmail({ token, noticeId }) {
      const owner = await tokenOwner('email_verification', token);
      await command(owner.userId, {}, tx => accountAuth.verifyEmail(tx, { userId: owner.userId, email: owner.email,
        tokenHash: owner.tokenHash, noticeId: noticeOf(noticeId) }));
      return { ok: true };
    },
    async startEmailChange({ actor, newEmail }) {
      const current = await read(async query => (await query('SELECT email FROM users WHERE id = $1', [actor?.userId])).rows[0]);
      if (!current) throw failure('SESSION_INVALID');
      const next = normalizeEmail(pgText(newEmail, { max: 254, field: 'email' }));
      const requestId = `emc_${randomUUID()}`;
      const token = newToken('ecc');
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: next, token, expiresAt: new Date(now() + emailChangeTtlMs) });
      return command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.startEmailChange(tx, { actor, oldEmail: current.email ? normalizeEmail(current.email) : null,
          newEmail: next, requestId, tokenHash: sha256String(token), delivery }), actor);
    },
    async resendEmailChange({ actor }) {
      const prior = await pendingChange(actor);
      const requestId = `emc_${randomUUID()}`;
      const token = newToken('ecc');
      const delivery = prepareMail({ kind: 'email_change_confirmation', userId: actor.userId, subjectRef: requestId,
        email: prior.new_email, token, expiresAt: new Date(now() + emailChangeTtlMs) });
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, requestId) },
        tx => accountAuth.resendEmailChange(tx, { actor, prior, requestId, tokenHash: sha256String(token), delivery }), actor));
    },
    async confirmEmailChange({ actor, token }) {
      const prior = await pendingChange(actor);
      const oldEmailNotice = prior.old_email ? prepareMail({ kind: 'email_changed_notice', userId: actor.userId,
        subjectRef: prior.request_id, email: prior.old_email, expiresAt: new Date(now() + NOTICE_TTL_MS) }) : null;
      return settle(await command(actor.userId, { evidence: changeEvidence(actor.userId, prior.request_id) },
        tx => accountAuth.confirmEmailChange(tx, { actor, prior,
          tokenHash: sha256String(pgText(token, { max: 512, field: 'token' })), oldEmailNotice }), actor));
    },

    issueReauth: ({ actor, proof, epoch }) => command(actor?.userId, {
      evidence: (tx, value) => exists(`SELECT 1 FROM account_tokens WHERE token_hash = $1 AND kind = 'reauth'`,
        [sha256String(String(value?.reauth_token))])(tx),
    }, tx => mfa.issueReauth(tx, { actor, proof, epoch }), actor),
    setupMfa: actor => guard(actor, () => read(query => mfa.setupMfa(query, actor))),
    inspectMfa: actor => guard(actor, () => read(query => mfa.inspectMfa(query, actor))),
    enableMfa: ({ actor, code, noticeId }) => command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
      tx => mfa.enableMfa(tx, { actor, code, noticeId: noticeOf(noticeId) }), actor),
    disableMfa: ({ actor, proof, noticeId }) => command(actor?.userId, {},
      tx => mfa.disableMfa(tx, { actor, proof, noticeId: noticeOf(noticeId) }), actor),
    regenerateRecovery: ({ actor, noticeId }) => command(actor?.userId, { evidence: codesEvidence(actor?.userId) },
      tx => mfa.regenerateRecovery(tx, { actor, noticeId: noticeOf(noticeId) }), actor),
    notices: actor => guard(actor, () => transactions.run(async tx => {
      await lockActor(tx, actor);
      return auth.listNotices(tx, actor);
    }, commandOptions)),
    exportAccount: ({ actor, receiptId }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_notices WHERE id = $1 AND user_id = $2', [receiptId, actor?.userId]),
    }, tx => accountAuth.exportAccount(tx, { actor, receiptId }), actor),
    deleteAccount: ({ actor, receiptId, retentionDays }) => command(actor?.userId, {
      evidence: exists('SELECT 1 FROM account_tombstones WHERE user_id = $1 AND receipt_id = $2', [actor?.userId, receiptId]),
    }, tx => accountAuth.deleteAccount(tx, { actor, receiptId, retentionDays }), actor),

    register: input => guard(null, () => signups.register(input)),
    // Login gate (§4.1): only the live, non-archived signup of that email counts.
    signupGate: email => read(async query => {
      const row = (await query(`SELECT id, status FROM pending_signups WHERE email_normalized = $1 AND archived_at IS NULL`,
        [normalizeEmail(pgText(email ?? '', { max: 254, field: 'email' }))])).rows[0];
      if (!row) return { blocked: false };
      return ACTIVE_PENDING_STATES.has(row.status) ? { blocked: true, status: row.status, signupId: row.id }
        : { blocked: false, status: row.status };
    }),
    verifySignup: input => guard(null, () => signups.verify(input)),
    resendSignup: input => guard(null, () => signups.resend(input)),
    signupStatus: input => guard(null, () => signups.status(input)),
    claimSignup: input => guard(null, () => signups.claimSignup(input)),
    finishSignup: input => guard(null, () => signups.finishSignup(input)),
    // §4.2: failSignup leaves the UUID null, so its witness is the provisional's seal (stampFailure writes it).
    failSignup: input => guard(null, () => signups.failSignup(input), { seal: true,
      user: typeof input?.signupId === 'string' && input.signupId ? stableUserId(input.signupId) : null }),

    claimDelivery: () => guard(null, () => processor.claim()),
    completeDelivery: (claimed, outcome) => guard(null, () => processor.complete(claimed, outcome)),
    // §2.4: at most 100 expired tokens or receipts per call, SKIP LOCKED, and only account_tokens.
    cleanup: () => guard(null, () => transactions.run(async tx => (await tx.query(`DELETE FROM account_tokens WHERE token_hash IN (
        SELECT token_hash FROM account_tokens WHERE expires_at <= clock_timestamp() ORDER BY expires_at
        LIMIT 100 FOR UPDATE SKIP LOCKED)`)).rowCount, commandOptions)),
  };

  return { sessions, accounts };
}

// P5 reads its start authority here: the exact autocommit snapshot and the epoch, before any flow exists.
function readOAuthStart(pool, epoch) {
  return auth.oauthSnapshot((sql, values) => pool.query(sql, values), epoch);
}

module.exports = { CONTRACT_CODES, MAX_COMMAND_ATTEMPTS, contractError, createAccountStore, createOAuthFlow,
  createPostgresAccounts, inCommand, readFlowEvidence, readOAuthStart };
