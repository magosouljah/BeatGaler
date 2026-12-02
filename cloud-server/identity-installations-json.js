'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { accountsDataPath } = require('./auth-helpers');
const { MAX_INSTALLATIONS_PER_ACCOUNT, MAX_NEW_INSTALLATION_ID_LENGTH, isStorableText } = require('./postgres-storable');
const { RESERVATION_TTL_MS } = require('./identity-installations');

const STATE_FIELDS = ['linkedAccounts', 'uploadedFiles', 'beatTopics', 'pendingTopicDeletes', 'messageRedirects'];

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// Own keys only, so that an ID such as `__proto__` is stored and read like any other.
function ownKeys(value) {
  return Object.assign(Object.create(null), value);
}

function readObject(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    parsed = null;
  }
  return ownKeys(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
}

// Write to the path that the lifecycle persistence filter expects (`<file>.tmp` for cloud-data.json), then rename.
function writeObject(file, suffix, value) {
  fs.writeFileSync(`${file}${suffix}`, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(`${file}${suffix}`, file);
}

// JSON mode only (development and tests, until E6). Links, with copies of the account's storage, live in cloud-data.json.
// The session's installation lives in authz-session-bindings.json, next to the OAuth guards. Every call uses the files,
// so it also sees the lifecycle filters. Reservations live in this process.
function createJsonInstallations({ dataDir, now }) {
  const accountsFile = accountsDataPath(dataDir);
  const stateFile = path.join(dataDir, 'cloud-data.json');
  const bindingsFile = path.join(dataDir, 'authz-session-bindings.json');
  const reservations = new Map();

  function readState() {
    const parsed = readObject(stateFile);
    return Object.fromEntries(STATE_FIELDS.map(field => [field, ownKeys(parsed[field])]));
  }

  function findUser(userId) {
    const { users } = readObject(accountsFile);
    return (Array.isArray(users) ? users : []).find(user => String(user?.id || '') === userId) || null;
  }

  // A link whose account no longer exists does not establish ownership.
  function currentLink(installationId, { linkedAccounts } = readState()) {
    const link = linkedAccounts[installationId];
    const ownerId = String(link?.beatgalerAccountId || '');
    return ownerId && findUser(ownerId) ? { ...link, ownerId } : null;
  }

  function reservedBy(installationId) {
    const reservation = reservations.get(installationId);
    return reservation?.until > now() ? reservation.token : null;
  }

  function check(installationId, userId, state = readState()) {
    if (!installationId || !isStorableText(installationId)) throw failure('INSTALLATION_ID_INVALID');
    if (userId && currentLink(installationId, state)?.ownerId === userId) return false;
    if (installationId.length > MAX_NEW_INSTALLATION_ID_LENGTH) throw failure('INSTALLATION_ID_INVALID');
    if (userId && Object.values(state.linkedAccounts).filter(link => link?.beatgalerAccountId === userId).length >= MAX_INSTALLATIONS_PER_ACCOUNT) {
      throw failure('INSTALLATION_LIMIT');
    }
    return true;
  }

  function bind({ installationId, userId, token = null }) {
    const state = readState();
    check(installationId, userId, state);
    const ownerId = currentLink(installationId, state)?.ownerId;
    if (ownerId && ownerId !== userId) throw failure('INSTALLATION_CONFLICT');
    if (!ownerId && token !== null && reservations.get(installationId)?.token !== token) throw failure('INSTALLATION_RESERVATION_LOST');
    if (!ownerId && token === null && reservedBy(installationId)) throw failure('INSTALLATION_CLAIM_BUSY');
    const user = findUser(userId);
    if (!user?.storageChatId) throw failure('INSTALLATION_AUTHORITY_UNAVAILABLE');
    const storageChatId = Number(user.storageChatId);
    state.linkedAccounts[installationId] = {
      beatgalerAccountId: userId,
      beatgalerUsername: user.username,
      telegramUserId: storageChatId,
      telegramUsername: user.username,
      connectedAt: now(),
      storageChatId,
      storageChatTitle: user.storageChatTitle || user.username,
      storageLinkedAt: user.storageCreatedAt || now(),
    };
    writeObject(stateFile, '.tmp', state);
    reservations.delete(installationId);
  }

  function unbind({ installationId, userId }) {
    const state = readState();
    if (String(state.linkedAccounts[installationId]?.beatgalerAccountId || '') !== userId) return false;
    delete state.linkedAccounts[installationId];
    writeObject(stateFile, '.tmp', state);
    return true;
  }

  function updateLinks(user, change) {
    const state = readState();
    const own = Object.entries(state.linkedAccounts).filter(([, link]) => String(link?.beatgalerAccountId || '') === user.id);
    for (const [installationId, link] of own) state.linkedAccounts[installationId] = { ...link, ...change };
    if (own.length) writeObject(stateFile, '.tmp', state);
  }

  return Object.freeze({
    check: ({ installationId, userId }) => check(installationId, userId),
    async owner(installationId) {
      return currentLink(installationId)?.ownerId ?? null;
    },
    async list(userId) {
      return Object.entries(readState().linkedAccounts)
        .filter(([, link]) => String(link?.beatgalerAccountId || '') === userId).map(([installationId]) => installationId);
    },
    async reserve({ installationId, token, userId, ttlMs = RESERVATION_TTL_MS }) {
      check(installationId, userId);
      const ownerId = currentLink(installationId)?.ownerId;
      if (ownerId) return ownerId === userId ? 'owned' : 'conflict';
      if (![null, token].includes(reservedBy(installationId))) return 'busy';
      reservations.set(installationId, { token, until: now() + ttlMs });
      return 'reserved';
    },
    async renew({ installationId, token, userId, ttlMs = RESERVATION_TTL_MS }) {
      const ownerId = currentLink(installationId)?.ownerId;
      if (!ownerId && reservedBy(installationId) === token) reservations.set(installationId, { token, until: now() + ttlMs });
      else if (!ownerId || ownerId !== userId) throw failure('INSTALLATION_RESERVATION_LOST');
    },
    async release({ installationId, token }) {
      return reservations.get(installationId)?.token === token && reservations.delete(installationId);
    },
    bind,
    unbind,
    associate(sessionHash, { installationId, userId, expiresAt }) {
      const bindings = readObject(bindingsFile);
      bindings[sessionHash] = { installationId, tenantId: userId, boundAt: now(), expiresAt };
      writeObject(bindingsFile, '.tmp-authz', bindings);
    },
    // The same two fields that the PostgreSQL port adds to a session, and whether its association expired before it did.
    // Old session records can also name an installation.
    ofSession(sessionHash, record, userId) {
      const binding = readObject(bindingsFile)[sessionHash];
      const expiresAt = Number(binding?.expiresAt || 0);
      const expired = expiresAt > 0 && expiresAt <= now();
      const tenantId = String(binding?.tenantId || record.tenantId || userId);
      const installationId = tenantId === userId ? String(binding?.installationId || record.installationId || '').trim() : '';
      const link = installationId && !expired ? currentLink(installationId) : null;
      return {
        ...(expired && { installation_expired: true }),
        installation_id: installationId || null,
        installation_linked_at: link?.ownerId === userId ? new Date(Number(link.connectedAt) || 0) : null,
      };
    },
    rebindStorage(user) {
      const storageChatId = Number(user.storageChatId);
      updateLinks(user, {
        beatgalerAccountId: user.id,
        beatgalerUsername: user.username,
        telegramUserId: storageChatId,
        storageChatId,
        storageChatTitle: user.storageChatTitle,
      });
    },
  });
}

module.exports = { createJsonInstallations };
