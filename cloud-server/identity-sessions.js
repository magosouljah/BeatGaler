'use strict';

const { randomBytes } = require('node:crypto');
const { sha256String } = require('./auth-helpers');
const {
  INSTALLATION_ERRORS, bindInstallation, lockInstallation, readOwner, unbindInstallation,
} = require('./identity-installations');
const { requireRowCount, userWitness } = require('./identity-transaction');

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const NOT_AUTHORIZED = 'INSTALLATION_NOT_AUTHORIZED';
const COMMAND_ERRORS = new Set([
  INVALID, NOT_AUTHORIZED, 'IDENTITY_COMMIT_INDETERMINATE', 'IDENTITY_TX_ABORTED',
  'IDENTITY_TX_TIMEOUT', 'IDENTITY_TX_UNAVAILABLE', ...INSTALLATION_ERRORS,
]);

// `i` matches only while the session's user owns the session's installation.
const LIVE_SESSION = `
  FROM auth_sessions AS s
  JOIN users AS u ON u.id = s.user_id
  LEFT JOIN account_installations AS i ON i.installation_id = s.installation_id AND i.user_id = s.user_id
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

  // `installation_id` is the session's installation, or null if it has none. `installation_linked_at` is null unless the
  // session's user owns that installation.
  function resolve(sessionHash) {
    return read(`SELECT s.user_id, s.expires_at, u.username, u.username_source, u.email,
        s.installation_id, i.linked_at AS installation_linked_at
      ${LIVE_SESSION} AND s.session_key_hash = $1`, [sessionHash]).then(rows => rows[0] ?? null);
  }

  function list(userId) {
    return read(`SELECT s.session_key_hash, s.created_at, s.expires_at
      ${LIVE_SESSION} AND s.user_id = $1 ORDER BY s.created_at DESC`, [userId]);
  }

  async function isLive(tx, userId, sessionHash, installationId = null) {
    const { rowCount } = await tx.query(`SELECT 1 ${LIVE_SESSION} AND s.session_key_hash = $1 AND s.user_id = $2
      AND ($3::text IS NULL OR (s.installation_id = $3 AND i.user_id = s.user_id))`,
    [sessionHash, userId, installationId]);
    return rowCount === 1;
  }

  // After an uncertain COMMIT, the witness transaction must also `confirm` what the command promises to its caller.
  async function command(userId, { credential, missingUser, confirm }, work) {
    const witness = userWitness(userId);
    const readCommandId = witness.read;
    if (confirm) {
      witness.read = async tx => {
        const id = await readCommandId(tx);
        return id === tx.commandId && await confirm(tx) ? id : null;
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

  // A caller that verified a password supplies its KDF snapshot as { hash, salt, algorithm }. With `installation`
  // ({ installationId, token }), the link and the session share one COMMIT. `beforeCommit` can still abort both.
  async function issue({ userId, credential, installation, beforeCommit }) {
    const token = randomBytes(32).toString('base64url');
    const newHash = sha256String(token);
    const installationId = installation ? installation.installationId : null;
    const confirm = tx => isLive(tx, userId, newHash, installationId);
    await command(userId, { credential, missingUser: invalidSession, confirm }, async tx => {
      if (installation) await bindInstallation(tx.query, { ...installation, userId });
      requireRowCount(await tx.query(`INSERT INTO auth_sessions (session_key_hash, user_id, created_at, expires_at, installation_id)
        VALUES ($1, $2, statement_timestamp(), statement_timestamp() + interval '1 millisecond' * $3::double precision, $4)`,
      [newHash, userId, SESSION_TTL_MS, installationId]), 1);
      beforeCommit?.();
    });
    return token;
  }

  // Links the installation to the user of a session that is still live, and makes it that session's installation.
  function link({ userId, sessionHash, installation }) {
    const confirm = tx => isLive(tx, userId, sessionHash, installation.installationId);
    return command(userId, { missingUser: invalidSession, confirm }, async tx => {
      await bindInstallation(tx.query, { ...installation, userId });
      // This locks the session row, so even a DELETE that does not lock the user cannot finish before this COMMIT.
      const { rowCount } = await tx.query(`UPDATE auth_sessions SET installation_id = $3
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
      [userId, sessionHash, installation.installationId]);
      if (rowCount !== 1) invalidSession();
    });
  }

  // A signup has no session yet, so only its reservation, or the link it already made, authorizes this one.
  function linkNewAccount({ userId, installation }) {
    const { installationId } = installation;
    const confirm = async tx => await readOwner(tx.query, installationId) === userId;
    return command(userId, { missingUser: invalidSession, confirm },
      // Without a token, bindInstallation would take a free installation.
      tx => bindInstallation(tx.query, { installationId, token: installation.token ?? '', userId }));
  }

  // Returns false when this user no longer owned the installation. The locks keep the order of every command: user,
  // installation, session. So the session is checked after the DELETE, and any refusal rolls it back.
  function unlink({ userId, sessionHash, installationId }) {
    return command(userId, { missingUser: invalidSession }, async tx => {
      const unlinked = await unbindInstallation(tx.query, { installationId, userId });
      const { rows } = await tx.query(`SELECT installation_id FROM auth_sessions
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp() FOR NO KEY UPDATE`,
      [userId, sessionHash]);
      if (rows.length !== 1) invalidSession();
      // The session moved to another installation after the request was authorized.
      if (rows[0].installation_id !== installationId) throw failure(NOT_AUTHORIZED);
      return unlinked;
    });
  }

  function revokeCapabilities(tx, userId, hash, reason, predicate) {
    return tx.query(`UPDATE direct_capabilities
      SET status = 'REVOKED', revoked_at = now(), revoke_reason = $3
      WHERE user_id = $1 AND status IN ('ACTIVE', 'AUTHORIZED') AND ${predicate}`, [userId, hash, reason]);
  }

  // Revocation returns the number of sessions deleted (zero on repetition). Only a logout sends `installationId`.
  function revoke({ userId, sessionHash, installationId }) {
    return command(userId, { missingUser: () => 0 }, async tx => {
      // Lock order: user, installation, session.
      if (installationId) await lockInstallation(tx.query, installationId);
      const { rowCount, rows } = await tx.query(`DELETE FROM auth_sessions WHERE user_id = $1 AND session_key_hash = $2
        RETURNING installation_id`, [userId, sessionHash]);
      // Only the command that ends the session unlinks, and only that session's installation. A session without one uses
      // the requested ID. A repeated logout, or a session that moved, must not undo another sign-in.
      if (installationId && rowCount === 1 && (rows[0].installation_id ?? installationId) === installationId) {
        await unbindInstallation(tx.query, { installationId, userId });
      }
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
    const confirm = tx => isLive(tx, userId, newHash);
    await command(userId, { credential, missingUser: invalidSession, confirm }, async tx => {
      const { rowCount } = await tx.query(`UPDATE auth_sessions SET session_key_hash = $3
        WHERE user_id = $1 AND session_key_hash = $2 AND expires_at > statement_timestamp()`,
      [userId, sessionHash, newHash]);
      if (rowCount !== 1) invalidSession();
      await revokeCapabilities(tx, userId, sessionHash, 'password_change', 'auth_session_hash = $2');
      if (write) await write(tx.query);
    });
    return token;
  }

  return { resolve, issue, revoke, revokeAll, rotate, list, link, linkNewAccount, unlink };
}

module.exports = { createIdentitySessions };
