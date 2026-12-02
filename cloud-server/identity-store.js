'use strict';

const path = require('node:path');
const { normalizeEmail, sha256String } = require('./auth-helpers');
const { providerIdentityRows } = require('./legacy-import-executor');
const { encryptionCallbacks, providerProfile } = require('./postgres-control-plane-runtime');
const { createIdentityInstallations } = require('./identity-installations');
const { createIdentitySessions } = require('./identity-sessions');
const { createIdentityTransactions } = require('./identity-transaction');
const { createIdentityVaults } = require('./identity-vaults');

const SECRET_KEY_VERSION_COLUMN = ['secret', 'key', 'version'].join('_');

// How the JSON file and the legacy snapshots name the vault of a user.
const VAULT_FIELDS = ['storageChatId', 'storageChatTitle', 'storageCreatedAt'];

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

// Only `vaults` decides the chat of an account. The process never loads a copy that a later save could write back.
function withoutVaults(auth) {
  return {
    ...auth,
    users: auth.users.map(user => Object.fromEntries(Object.entries(user).filter(([name]) => !VAULT_FIELDS.includes(name)))),
  };
}

// Call this before a save changes anything.
function assertWithoutVaults(auth) {
  const users = Array.isArray(auth?.users) ? auth.users : [];
  if (!users.some(user => VAULT_FIELDS.some(name => user?.[name] != null))) return;
  throw Object.assign(new Error('Refusing to save a vault outside its PostgreSQL authority.'), {
    code: 'LEGACY_VAULT_WRITE_BLOCKED',
  });
}

class IdentitySnapshot {
  #value;
  #usersById;
  #usersByEmail;

  constructor(value) {
    this.#value = structuredClone({ users: Array.isArray(value?.users) ? value.users : [] });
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

// Whether `file` is the `.tmp` of accounts that are virtual. Their path was resolved when the layer was installed.
function isVirtualSave(fsModule, file) {
  const resolved = path.resolve(String(file));
  return resolved.endsWith('.tmp') && virtualFiles.get(fsModule)?.has(resolved.slice(0, -'.tmp'.length)) === true;
}

function createPostgresSessionPort({ pool, flush, vaultCreationOpen }) {
  const transactions = createIdentityTransactions({ pool });
  const sessions = createIdentitySessions({ pool, transactions });
  const { owner, check, list, reserve, renew, release } = createIdentityInstallations({ pool, transactions });
  const vaults = createIdentityVaults({ pool, transactions, creationOpen: vaultCreationOpen });
  // Legacy user creation must be durable before the command can acquire a client.
  async function flushed() {
    try {
      await flush();
    } catch {
      const code = 'SESSION_AUTHORITY_UNAVAILABLE';
      throw Object.assign(new Error(code), { code });
    }
  }
  const afterFlush = command => async input => {
    await flushed();
    return command(input);
  };
  return Object.freeze({
    resolve: sessions.resolve,
    async issue({ userId, credential, installation, isPasswordOverrideCurrent }) {
      await flushed();
      const assertPasswordCurrent = () => {
        if (!isPasswordOverrideCurrent || isPasswordOverrideCurrent() === true) return;
        const code = 'SESSION_INVALID';
        throw Object.assign(new Error(code), { code });
      };
      // The override still lives outside PostgreSQL until E5. Check it after the last legacy wait, and again before the
      // COMMIT: a change so far leaves neither the session nor the link.
      assertPasswordCurrent();
      const token = await sessions.issue({ userId, credential, installation, beforeCommit: assertPasswordCurrent });
      try {
        // A reset sets the override before it deletes sessions. If that DELETE ran before this COMMIT, the override
        // has already changed here. If the override changes later, the DELETE will remove this session.
        // The link stays until E5, because it may be older than this sign-in.
        assertPasswordCurrent();
      } catch (error) {
        await sessions.revoke({ userId, sessionHash: sha256String(token) });
        throw error;
      }
      return token;
    },
    revoke: sessions.revoke,
    revokeAll: sessions.revokeAll,
    list: sessions.list,
    installations: Object.freeze({
      owner, check, list, reserve, renew, release,
      link: afterFlush(sessions.link),
      linkNewAccount: afterFlush(sessions.linkNewAccount),
      unlink: afterFlush(sessions.unlink),
    }),
    // The caller waits for `flush` once, before Telegram. `assign` must not wait: the group may already exist, and an
    // unrelated legacy failure must not prevent saving it.
    vaults: Object.freeze({ ...vaults, flush: flushed }),
  });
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
  IdentitySnapshot, assertWithoutVaults, createPostgresProviderWriter, createPostgresSessionPort, installVirtualIdentity, isVirtualSave,
  virtualIdentity, withoutVaults,
};
