'use strict';

const { randomBytes } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const { requireRowCount, userWitness } = require('./identity-transaction');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const COMMAND_ERRORS = new Set([
  INVALID, 'IDENTITY_COMMIT_INDETERMINATE', 'IDENTITY_TX_ABORTED',
  'IDENTITY_TX_TIMEOUT', 'IDENTITY_TX_UNAVAILABLE',
]);

const LIVE_SESSION = `
  FROM auth_sessions AS s
  JOIN users AS u ON u.id = s.user_id
  WHERE s.expires_at > statement_timestamp()
    AND NOT EXISTS (SELECT 1 FROM account_tombstones AS t WHERE t.user_id = u.id)`;

function failure(code) {
  // PostgreSQL details can contain session hashes and credential values.
  return Object.assign(new Error(code), { code });
}

function createIdentitySessions({ pool, transactions }) {
  async function read(sql, values) {
    try {
      return (await pool.query(sql, values)).rows;
    } catch {
      throw failure(UNAVAILABLE);
    }
  }

  function resolve(sessionHash) {
    return read(`SELECT s.user_id, s.expires_at, u.username, u.username_source, u.email
      ${LIVE_SESSION} AND s.session_key_hash = $1`, [sessionHash]).then(rows => rows[0] ?? null);
  }

  function list(userId) {
    return read(`SELECT s.session_key_hash, s.created_at, s.expires_at
      ${LIVE_SESSION} AND s.user_id = $1 ORDER BY s.created_at DESC`, [userId]);
  }

  async function command(userId, { newHash, credential, missingUser }, work) {
    const witness = userWitness(userId);
    const readCommandId = witness.read;
    if (newHash) {
      witness.read = async tx => {
        const id = await readCommandId(tx);
        if (id === tx.commandId) {
          const { rowCount } = await tx.query(`SELECT 1 ${LIVE_SESSION}
            AND s.session_key_hash = $1 AND s.user_id = $2`, [newHash, userId]);
          if (rowCount === 1) return id;
        }
        return null;
      };
    }
    try {
      return await transactions.run(async tx => {
        if (!await witness.lock(tx)) return missingUser();
        // READ COMMITTED needs a fresh statement after a wait on the user lock.
        const values = [userId];
        let condition = '';
        if (credential !== undefined) {
          values.push(credential?.hash, credential?.salt, credential?.algorithm);
          condition = 'AND u.password_hash = $2 AND u.password_salt = $3 AND u.password_hash_algorithm = $4';
        }
        const { rowCount } = await tx.query(`SELECT 1 FROM users AS u WHERE u.id = $1
          AND NOT EXISTS (SELECT 1 FROM account_tombstones AS t WHERE t.user_id = u.id)
          ${condition}`, values);
        if (rowCount !== 1) return missingUser();

        const result = await work(tx);
        requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1',
          [userId, tx.commandId]), 1);
        return result;
      }, { witness });
    } catch (error) {
      throw failure(COMMAND_ERRORS.has(error?.code) ? error.code : UNAVAILABLE);
    }
  }

  function invalidSession() {
    throw failure(INVALID);
  }

  // A caller that verified a password supplies its KDF snapshot as { hash, salt, algorithm }.
  async function issue({ userId, credential }) {
    // Same format as createAuthSessionIssuer in identity-store.js.
    const token = randomBytes(32).toString('base64url');
    const newHash = sha256String(token);
    await command(userId, { newHash, credential, missingUser: invalidSession }, async tx => {
      requireRowCount(await tx.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '1 millisecond' * $3::double precision)`,
      [newHash, userId, SESSION_TTL_MS]), 1);
    });
    return token;
  }

  function revokeCapabilities(tx, userId, hash, reason, predicate) {
    return tx.query(`UPDATE direct_capabilities
      SET status = 'REVOKED', revoked_at = now(), revoke_reason = $3
      WHERE user_id = $1 AND status IN ('ACTIVE', 'AUTHORIZED') AND ${predicate}`, [userId, hash, reason]);
  }

  // Revocation returns the number of sessions deleted (zero on repetition).
  function revoke({ userId, sessionHash }) {
    return command(userId, { missingUser: () => 0 }, async tx => {
      const { rowCount } = await tx.query('DELETE FROM auth_sessions WHERE user_id = $1 AND session_key_hash = $2',
        [userId, sessionHash]);
      await revokeCapabilities(tx, userId, sessionHash, 'session_revoke_one', 'auth_session_hash = $2');
      return rowCount;
    });
  }

  function revokeAll({ userId, exceptHash = null }) {
    return command(userId, { missingUser: () => 0 }, async tx => {
      const { rowCount } = await tx.query(`DELETE FROM auth_sessions
        WHERE user_id = $1 AND session_key_hash IS DISTINCT FROM $2`, [userId, exceptHash]);
      await revokeCapabilities(tx, userId, exceptHash, 'session_revoke_all', 'auth_session_hash IS DISTINCT FROM $2');
      return rowCount;
    });
  }

  // Additional SQL runs on the same transaction and can be retried. Prepare KDF and external work beforehand.
  async function rotate({ userId, sessionHash, credential, write }) {
    const token = randomBytes(32).toString('base64url');
    const newHash = sha256String(token);
    await command(userId, { newHash, credential, missingUser: invalidSession }, async tx => {
      const { rowCount } = await tx.query(`UPDATE auth_sessions SET session_key_hash = $3
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
      [userId, sessionHash, newHash]);
      if (rowCount !== 1) invalidSession();
      await revokeCapabilities(tx, userId, sessionHash, 'password_change', 'auth_session_hash = $2');
      if (write) await write(tx.query);
    });
    return token;
  }

  return { resolve, issue, revoke, revokeAll, rotate, list };
}

module.exports = { createIdentitySessions };
