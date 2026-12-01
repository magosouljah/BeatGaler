'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { accountsDataPath, sha256String } = require('./auth-helpers');
const { createJsonInstallations } = require('./identity-installations-json');
const { createJsonVaults } = require('./identity-vaults-json');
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
  const installations = createJsonInstallations({ dataDir, now });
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

  const vaults = createJsonVaults({ readUsers: () => read().users, rebindStorage: installations.rebindStorage });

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

  function requireLive(userId, sessionHash) {
    const session = liveRows(userId).find(row => row.session_key_hash === sessionHash);
    if (!session) throw failure('SESSION_INVALID');
    return session;
  }

  // Returns the sessions that this call removed. Another call may have removed some during the wait.
  async function remove(sessions, reason) {
    for (const { session_key_hash: authSessionHash } of sessions) {
      const store = getCapabilityStore();
      if (typeof store?.revokeAuthSession !== 'function') throw failure('DIRECT_CAPABILITY_REVOKE_FAILED');
      await store.revokeAuthSession({ authSessionHash, reason });
    }
    const removed = sessions.filter(session => records.delete(session.session_key_hash));
    if (removed.length) save();
    return removed;
  }

  return Object.freeze({
    async resolve(sessionHash) {
      const { users, sessions } = read();
      const session = Object.hasOwn(sessions, sessionHash) ? row(sessionHash, sessions[sessionHash]) : null;
      const user = session && users.find(entry => String(entry?.id || '') === session.user_id);
      const vault = vaults.vaultOf(user);
      return user ? {
        ...session, username: user.username, username_source: user.usernameSource, email: user.email,
        ...installations.ofSession(sessionHash, session, session.user_id),
        vault_chat_id: vault?.telegram_chat_id ?? null,
        vault_title: vault?.title ?? null,
        vault_created_at: vault?.created_at ?? null,
      } : null;
    },
    async issue({ userId, installation, isPasswordOverrideCurrent }) {
      if (isPasswordOverrideCurrent && isPasswordOverrideCurrent() !== true) throw failure('SESSION_INVALID');
      if (installation) installations.bind({ ...installation, userId });
      const token = randomBytes(32).toString('base64url');
      const sessionHash = sha256String(token);
      const expiresAt = now() + SESSION_TTL_MS;
      records.set(sessionHash, { userId, createdAt: now(), expiresAt });
      save();
      if (installation) installations.associate(sessionHash, { ...installation, userId, expiresAt });
      return token;
    },
    async revoke({ userId, sessionHash, installationId }) {
      const [ended] = await remove(
        liveRows(userId).filter(session => session.session_key_hash === sessionHash), 'session_revoke_one');
      if (!ended) return 0;
      const own = installations.ofSession(sessionHash, ended, userId).installation_id;
      if (installationId && (own ?? installationId) === installationId) installations.unbind({ installationId, userId });
      return 1;
    },
    async revokeAll({ userId, exceptHash = null }) {
      const others = liveRows(userId).filter(session => session.session_key_hash !== exceptHash);
      return (await remove(others, 'session_revoke_all')).length;
    },
    async list(userId) {
      return liveRows(userId).sort((a, b) => b.created_at - a.created_at);
    },
    installations: Object.freeze({
      owner: installations.owner,
      list: installations.list,
      reserve: installations.reserve,
      renew: installations.renew,
      release: installations.release,
      async link({ userId, sessionHash, installation }) {
        const session = requireLive(userId, sessionHash);
        installations.bind({ ...installation, userId });
        installations.associate(sessionHash, { ...installation, userId, expiresAt: session.expires_at.getTime() });
      },
      async linkNewAccount({ userId, installation }) {
        installations.bind({ ...installation, token: installation.token ?? '', userId });
      },
      async unlink({ userId, sessionHash, installationId }) {
        const session = requireLive(userId, sessionHash);
        if (installations.ofSession(sessionHash, session, userId).installation_id !== installationId) {
          throw failure('INSTALLATION_NOT_AUTHORIZED');
        }
        return installations.unbind({ installationId, userId });
      },
    }),
    vaults: vaults.operations,
    json: Object.freeze({
      clearInstallationStorage: installations.clearStorage,
      rebindInstallationStorage: installations.rebindStorage,
      onAssignVault: vaults.onAssign,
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
