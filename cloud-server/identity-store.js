'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { normalizeEmail } = require('./auth-helpers');
const { providerIdentityRows } = require('./legacy-import-executor');
const { encryptionCallbacks, providerProfile } = require('./postgres-control-plane-runtime');
const { createIdentitySessions } = require('./identity-sessions');
const { createIdentityTransactions } = require('./identity-transaction');

const SECRET_KEY_VERSION_COLUMN = ['secret', 'key', 'version'].join('_');

const virtualFiles = new WeakMap();
const userIdKey = user => String(user?.id || '');
const userEmailKey = user => normalizeEmail(user?.email);

function indexUsers(users, keyFor) {
  const index = new Map();
  try {
    for (const user of users) {
      const key = keyFor(user);
      // The legacy find returns the first matching entry, even for duplicate keys.
      if (!index.has(key)) index.set(key, user);
    }
    return index;
  } catch {
    // Retain the lazy lookup for legacy records whose fields cannot be coerced.
    return null;
  }
}

class IdentitySnapshot {
  #value;
  #sessions;
  #usersById;
  #usersByEmail;

  constructor(value) {
    this.#value = structuredClone({
      users: Array.isArray(value?.users) ? value.users : [],
      sessions: value?.sessions && typeof value.sessions === 'object' && !Array.isArray(value.sessions)
        ? value.sessions
        : {},
    });
    this.#sessions = new Map(Object.entries(this.#value.sessions));
    this.#usersById = indexUsers(this.#value.users, userIdKey);
    this.#usersByEmail = indexUsers(this.#value.users, userEmailKey);
  }

  copy() {
    return structuredClone(this.#value);
  }

  // M7.4f: copia, en orden, solo los usuarios cuya clave de id (`String(user?.id || '')`) acepta `keep`.
  // `keep` recibe la cadena, nunca el registro, así que no puede mutar el índice.
  copyUsersWhere(keep) {
    const picked = [];
    for (const user of this.#value.users) if (keep(userIdKey(user))) picked.push(user);
    return structuredClone(picked);
  }

  session(hash) {
    return structuredClone(this.#sessions.get(hash));
  }

  userById(id) {
    const user = this.#usersById && typeof id === 'string'
      ? this.#usersById.get(id)
      : this.#value.users.find(entry => userIdKey(entry) === String(id));
    return structuredClone(user || null);
  }

  userByEmail(email) {
    const key = normalizeEmail(email);
    const user = this.#usersByEmail
      ? this.#usersByEmail.get(key)
      : this.#value.users.find(entry => userEmailKey(entry) === key);
    return structuredClone(user || null);
  }
}

function installVirtualIdentity(fsModule, file, initialRaw, isShadowed) {
  let files = virtualFiles.get(fsModule);
  if (!files) {
    files = new Map();
    virtualFiles.set(fsModule, files);
  }
  const previous = files.get(file);
  let current = new IdentitySnapshot(initialRaw == null ? null : JSON.parse(initialRaw));
  // A direct write to the final virtual path shadows the committed bytes in the legacy bridge.
  const read = () => isShadowed() ? null : current;
  files.set(file, read);
  return {
    read,
    commit(value) { current = new IdentitySnapshot(value); },
    uninstall() {
      if (previous) files.set(file, previous);
      else files.delete(file);
    },
  };
}

function virtualIdentity(fsModule, file) {
  return virtualFiles.get(fsModule)?.get(path.resolve(file))?.();
}

function createPostgresSessionPort({ pool, flush }) {
  const sessions = createIdentitySessions({ pool, transactions: createIdentityTransactions({ pool }) });
  return Object.freeze({
    resolve: sessions.resolve,
    async issue({ userId, credential, isPasswordOverrideCurrent }) {
      // Legacy user creation must be durable before the session transaction can acquire a client.
      try {
        await flush();
      } catch {
        const code = 'SESSION_AUTHORITY_UNAVAILABLE';
        throw Object.assign(new Error(code), { code });
      }
      // The override still lives outside PostgreSQL until E5. Check it after the last legacy wait.
      if (isPasswordOverrideCurrent && isPasswordOverrideCurrent() !== true) {
        const code = 'SESSION_INVALID';
        throw Object.assign(new Error(code), { code });
      }
      return sessions.issue({ userId, credential });
    },
    revoke: sessions.revoke,
    revokeAll: sessions.revokeAll,
    list: sessions.list,
  });
}

function createAuthSessionIssuer({ authSessions, sessionKey, saveAuthData, writeIdentitySession, ttlMs }) {
  return function createAuthSession(userId) {
    const token = randomBytes(32).toString('base64url');
    const hash = sessionKey(token);
    authSessions.set(hash, { userId, createdAt: Date.now(), expiresAt: Date.now() + ttlMs });
    if (writeIdentitySession) {
      // R3 (M7.5n-n4a-r): the token only exists for the caller after its COMMIT. A failed COMMIT rejects here
      // (the shared runtime stays poisoned), so no path can build a response or a pending OAuth result with it;
      // the durability barrier still produces the X80 503 without cookies.
      return Promise.resolve(saveAuthData(() => writeIdentitySession(hash))).then(() => token);
    }
    saveAuthData();
    return token;
  };
}

function createPostgresSessionWriter(runtime, initialAuth, prepareProviderWrite) {
  let previousSessions = initialAuth.sessions || {};

  return function saveIdentitySnapshot(snapshot, createdSessionHash) {
    const sessions = snapshot.sessions || {};
    const removed = Object.keys(previousSessions).filter(hash => !Object.hasOwn(sessions, hash));
    previousSessions = sessions;
    // Use the record that passed the legacy lifecycle and registration filters.
    const created = createdSessionHash && sessions[createdSessionHash];
    const writeProviders = prepareProviderWrite?.(snapshot);
    return runtime.saveAuthSnapshot(snapshot, removed.length || created || writeProviders ? async client => {
      if (removed.length) {
        await client.query('DELETE FROM auth_sessions WHERE session_key_hash=ANY($1::text[])', [removed]);
      }
      if (created) {
        // X111: no se persiste ninguna sesión nueva para una cuenta con lápida durable, aunque este proceso aún no
        // la conozca (otro Cloud la borró): otro proceso o un reinicio no la verán. NO invalida la sesión en la memoria
        // de este proceso ni las sesiones previas fuera de /auth/*; eso exige proceso único (advisory lock) o n5.
        await client.query(`INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at)
          SELECT $1::text,$2::text,$3::timestamptz,$4::timestamptz
          WHERE NOT EXISTS (SELECT 1 FROM account_tombstones WHERE user_id=$2::text)
          ON CONFLICT(session_key_hash) DO UPDATE SET user_id=EXCLUDED.user_id,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at`,
        [createdSessionHash, String(created.userId), new Date(created.createdAt), new Date(created.expiresAt)]);
      }
      if (writeProviders) await writeProviders(client);
    } : undefined);
  };
}

function captureProviderRows(snapshot) {
  let rows;
  return () => {
    if (rows) return rows;
    const captured = new Map();
    for (const user of snapshot.users || []) {
      for (const row of providerIdentityRows(user)) {
        captured.set(row.id, { ...row, json: JSON.stringify(row) });
      }
    }
    rows = captured;
    return rows;
  };
}

function createPostgresProviderWriter(cryptoConfig, initialAuth) {
  const { encrypt } = encryptionCallbacks(cryptoConfig);
  let previousRows = captureProviderRows(initialAuth);

  // Filtered snapshots retain subject replacement, tombstone removal and scrubbing
  // of legacy X tokens even on saves from other account operations.
  return function prepareProviderWrite(snapshot) {
    const readPrevious = previousRows;
    const readCurrent = captureProviderRows(snapshot);
    previousRows = readCurrent;
    return async client => {
      const previous = readPrevious();
      const current = readCurrent();
      const removed = [...previous.keys()].filter(id => !current.has(id));
      if (removed.length) {
        await client.query('DELETE FROM provider_identities WHERE id=ANY($1::text[])', [removed]);
      }
      for (const [id, row] of current) {
        if (previous.get(id)?.json === row.json) continue;
        const { user_id: userId, provider, provider_subject: subject, record: original } = row;
        const access = original.accessToken ? encrypt(original.accessToken, { aad: `provider:${provider}:${userId}:access` }) : null;
        const refresh = original.refreshToken ? encrypt(original.refreshToken, { aad: `provider:${provider}:${userId}:refresh` }) : null;
        const keyVersions = [access?.keyVersion, refresh?.keyVersion].filter(Boolean);
        if (new Set(keyVersions).size > 1) throw new Error(`Provider ${provider} for ${userId} used mixed key versions.`);
        await client.query(`INSERT INTO provider_identities(
            id,user_id,provider,provider_subject,profile,access_token_ciphertext,access_token_nonce,
            refresh_token_ciphertext,refresh_token_nonce,${SECRET_KEY_VERSION_COLUMN},token_expires_at
          ) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)
          ON CONFLICT(id) DO UPDATE SET
            user_id=EXCLUDED.user_id,provider=EXCLUDED.provider,provider_subject=EXCLUDED.provider_subject,profile=EXCLUDED.profile,
            access_token_ciphertext=EXCLUDED.access_token_ciphertext,access_token_nonce=EXCLUDED.access_token_nonce,
            refresh_token_ciphertext=EXCLUDED.refresh_token_ciphertext,refresh_token_nonce=EXCLUDED.refresh_token_nonce,
            ${SECRET_KEY_VERSION_COLUMN}=EXCLUDED.${SECRET_KEY_VERSION_COLUMN},token_expires_at=EXCLUDED.token_expires_at,updated_at=now()`,
        [id,userId,provider,subject,JSON.stringify(providerProfile(original)),access?.ciphertext || null,access?.nonce || null,
          refresh?.ciphertext || null,refresh?.nonce || null,keyVersions[0] || null,original.tokenExpiresAt ? new Date(Number(original.tokenExpiresAt)) : null]);
      }
    };
  };
}

module.exports = {
  IdentitySnapshot, installVirtualIdentity, virtualIdentity, createAuthSessionIssuer, createPostgresSessionWriter,
  createPostgresProviderWriter, createPostgresSessionPort,
};
