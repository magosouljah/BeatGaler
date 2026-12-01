'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { accountsDataPath, sha256String } = require('./auth-helpers');
const { SESSION_TTL_MS } = require('./session-authority');

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// JSON mode only (development and tests, until E6): the same interface as the PostgreSQL port.
// server-core still writes users and sessions together in accounts-data.json, using the hooks in `json`.
function createJsonSessionPort({
  dataDir = require('./state-dir').STATE_DIR,
  now = () => Date.now(),
  getCapabilityStore = () => null,
} = {}) {
  const file = accountsDataPath(dataDir);
  const records = new Map();
  let save = () => {};

  // Reads always use the file, so they also see the lifecycle filters and external changes.
  function read() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      parsed = null;
    }
    const sessions = parsed?.sessions;
    return {
      users: Array.isArray(parsed?.users) ? parsed.users : [],
      sessions: sessions && typeof sessions === 'object' && !Array.isArray(sessions) ? sessions : {},
    };
  }

  function row(sessionHash, record) {
    const expiresAt = Number(record?.expiresAt || record?.expires_at || 0);
    const userId = String(record?.userId || record?.user_id || '');
    if (!userId || expiresAt <= now()) return null;
    return {
      ...record,
      session_key_hash: sessionHash,
      user_id: userId,
      created_at: new Date(Number(record.createdAt || record.created_at || 0) || now()),
      expires_at: new Date(expiresAt),
    };
  }

  function liveRows(userId) {
    return Object.entries(read().sessions).map(([hash, record]) => row(hash, record))
      .filter(session => session?.user_id === String(userId));
  }

  async function remove(sessions, reason) {
    for (const { session_key_hash: authSessionHash } of sessions) {
      const store = getCapabilityStore();
      if (typeof store?.revokeAuthSession !== 'function') throw failure('DIRECT_CAPABILITY_REVOKE_FAILED');
      await store.revokeAuthSession({ authSessionHash, reason });
    }
    if (sessions.filter(session => records.delete(session.session_key_hash)).length) save();
    return sessions.length;
  }

  return Object.freeze({
    async resolve(sessionHash) {
      const { users, sessions } = read();
      const session = Object.hasOwn(sessions, sessionHash) ? row(sessionHash, sessions[sessionHash]) : null;
      const user = session && users.find(entry => String(entry?.id || '') === session.user_id);
      return user ? { ...session, username: user.username, username_source: user.usernameSource, email: user.email } : null;
    },
    async issue({ userId, isPasswordOverrideCurrent }) {
      if (isPasswordOverrideCurrent && isPasswordOverrideCurrent() !== true) throw failure('SESSION_INVALID');
      const token = randomBytes(32).toString('base64url');
      records.set(sha256String(token), { userId, createdAt: now(), expiresAt: now() + SESSION_TTL_MS });
      save();
      return token;
    },
    async revoke({ userId, sessionHash }) {
      return remove(liveRows(userId).filter(session => session.session_key_hash === sessionHash), 'session_revoke_one');
    },
    async revokeAll({ userId, exceptHash = null }) {
      return remove(liveRows(userId).filter(session => session.session_key_hash !== exceptHash), 'session_revoke_all');
    },
    async list(userId) {
      return liveRows(userId).sort((a, b) => b.created_at - a.created_at);
    },
    json: Object.freeze({
      load(sessions) {
        for (const [hash, record] of Object.entries(sessions || {})) {
          if (Number(record?.expiresAt || 0) > now()) records.set(hash, record);
        }
      },
      records: () => Object.fromEntries(records),
      onChange(write) { save = write; },
    }),
  });
}

module.exports = { createJsonSessionPort };
