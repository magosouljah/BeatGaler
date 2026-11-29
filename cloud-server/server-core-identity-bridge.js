// Puente de identidad de server-core (§7, M7.5n-n2). Las 11 primitivas que usan
// signup-activation-coordinator, provider-identity-authority y el cambio de correo
// de server.js. No guarda estado propio: opera sobre los Map de usuarios y las
// funciones que server-core le entrega explícitamente en `core`.

const REQUIRED_MAPS = ['beatGalerUsers', 'beatGalerUsersById'];
const REQUIRED_FUNCTIONS = [
  'normalizeBeatGalerUsername', 'normalizeEmail', 'findUserByEmail', 'generateBeatGalerHandle', 'ensurePlanState',
  'saveAuthData', 'ensureUserStorage', 'bindInstallationToBeatGalerUser', 'createAuthSession', 'accountPublicPayload',
];

function validBeatGalerUsername(username) {
  return /^[a-z0-9._]{3,20}#\d{4}$/.test(username) || /^[a-z0-9_]{1,15}$/.test(username);
}

function createIdentityBridge(core = {}) {
  const missing = [
    ...REQUIRED_MAPS.filter(name => !(core[name] instanceof Map)),
    ...REQUIRED_FUNCTIONS.filter(name => typeof core[name] !== 'function'),
  ];
  if (missing.length) {
    throw Object.assign(new Error(`Identity bridge dependencies missing: ${missing.join(', ')}.`), { code: 'AUTH_BRIDGE_CORE_INCOMPLETE' });
  }
  const {
    beatGalerUsers, beatGalerUsersById, normalizeBeatGalerUsername, normalizeEmail, findUserByEmail, generateBeatGalerHandle,
    ensurePlanState, saveAuthData, saveProviderIdentity = saveAuthData, ensureUserStorage,
    bindInstallationToBeatGalerUser, createAuthSession, accountPublicPayload,
  } = core;

  return Object.freeze({
    userIdByUsername(usernameInput) {
      return beatGalerUsers.get(normalizeBeatGalerUsername(usernameInput))?.id || null;
    },
    adoptIdentityUser(input = {}) {
      const userId = String(input.id || '').trim();
      const nextUsername = normalizeBeatGalerUsername(input.username || '');
      if (!userId || !nextUsername || !validBeatGalerUsername(nextUsername)) {
        throw Object.assign(new Error('Stable user id and valid username are required.'), { code: 'AUTH_BRIDGE_IDENTITY_INPUT_INVALID' });
      }
      const usernameOwner = beatGalerUsers.get(nextUsername);
      if (usernameOwner && String(usernameOwner.id) !== userId) {
        throw Object.assign(new Error('Authoritative username is already owned by another local user.'), { code: 'AUTH_BRIDGE_USERNAME_CONFLICT' });
      }

      let user = beatGalerUsersById.get(userId) || null;
      if (!user) {
        user = {
          id: userId,
          username: nextUsername,
          usernameSource: String(input.usernameSource || 'beatgaler'),
          email: input.email ? normalizeEmail(input.email) : null,
          passwordSalt: input.passwordSalt || null,
          passwordHash: input.passwordHash || null,
          createdAt: Number(input.createdAt || Date.now()),
          storageChatId: input.storageChatId == null ? null : String(input.storageChatId),
          storageChatTitle: input.storageChatTitle || null,
          storageCreatedAt: input.storageCreatedAt || null,
          providers: {},
        };
        ensurePlanState(user, { newAccount: false });
        beatGalerUsersById.set(userId, user);
      } else {
        const previousUsername = normalizeBeatGalerUsername(user.username);
        if (previousUsername && previousUsername !== nextUsername && beatGalerUsers.get(previousUsername)?.id === userId) {
          beatGalerUsers.delete(previousUsername);
        }
        user.username = nextUsername;
        user.usernameSource = String(input.usernameSource || user.usernameSource || 'beatgaler');
        if (input.email !== undefined) user.email = input.email ? normalizeEmail(input.email) : null;
        if (input.passwordHash !== undefined) user.passwordHash = input.passwordHash || null;
        if (input.passwordSalt !== undefined) user.passwordSalt = input.passwordSalt || null;
        if (input.createdAt != null) user.createdAt = Number(input.createdAt) || user.createdAt;
        if (input.storageChatId !== undefined) user.storageChatId = input.storageChatId == null ? null : String(input.storageChatId);
        if (input.storageChatTitle !== undefined) user.storageChatTitle = input.storageChatTitle || null;
        if (input.storageCreatedAt !== undefined) user.storageCreatedAt = input.storageCreatedAt || null;
      }

      user.providers = user.providers || {};
      const provider = String(input.provider || '').toLowerCase();
      const providerSubject = String(input.providerSubject || '').trim();
      if (provider && providerSubject) {
        user.providers[provider] = {
          ...(user.providers[provider] || {}),
          id: providerSubject,
          ...(input.providerProfile && typeof input.providerProfile === 'object' ? input.providerProfile : {}),
        };
      }
      beatGalerUsers.set(nextUsername, user);
      // Sin persistir, el almacén (accountsSnapshot) conserva el email anterior y el inicio de sesión con el nuevo falla.
      const result = { userId: user.id, username: user.username, storageReady: Boolean(user.storageChatId) };
      if (provider && providerSubject) {
        const persisted = saveProviderIdentity();
        return persisted ? persisted.then(() => result) : result;
      }
      saveAuthData();
      return result;
    },

    setUsernameByUserId(userIdInput, usernameInput, sourceInput = 'beatgaler') {
      const userId = String(userIdInput || '').trim();
      const nextUsername = normalizeBeatGalerUsername(usernameInput);
      const user = beatGalerUsersById.get(userId) || null;
      if (!user) return { found: false, userId, username: nextUsername };
      if (!nextUsername || !validBeatGalerUsername(nextUsername)) {
        throw Object.assign(new Error('Authoritative username is invalid.'), { code: 'AUTH_BRIDGE_USERNAME_INVALID' });
      }
      const owner = beatGalerUsers.get(nextUsername);
      if (owner && String(owner.id) !== userId) {
        throw Object.assign(new Error('Authoritative username is already owned by another local user.'), { code: 'AUTH_BRIDGE_USERNAME_CONFLICT' });
      }
      const previousUsername = normalizeBeatGalerUsername(user.username);
      if (previousUsername && previousUsername !== nextUsername && beatGalerUsers.get(previousUsername)?.id === userId) {
        beatGalerUsers.delete(previousUsername);
      }
      user.username = nextUsername;
      user.usernameSource = String(sourceInput || 'beatgaler');
      beatGalerUsers.set(nextUsername, user);
      return { found: true, userId: user.id, username: user.username };
    },

    disconnectProviderByUserId(userIdInput, providerInput, authoritativeUsername) {
      const userId = String(userIdInput || '').trim();
      const provider = String(providerInput || '').toLowerCase();
      const user = beatGalerUsersById.get(userId) || null;
      if (!user) return { found: false, userId };
      if (authoritativeUsername && normalizeBeatGalerUsername(user.username) !== normalizeBeatGalerUsername(authoritativeUsername)) {
        this.setUsernameByUserId(userId, authoritativeUsername, 'beatgaler');
      }
      if (user.providers) delete user.providers[provider];
      const result = { found: true, userId, username: user.username };
      const persisted = saveProviderIdentity();
      return persisted ? persisted.then(() => result) : result;
    },

    adoptOrCreatePasswordUser(input = {}) {
      const userId = String(input.id || '').trim();
      const email = normalizeEmail(input.email);
      const passwordHash = String(input.passwordHash || '').trim();
      const passwordSalt = String(input.passwordSalt || '').trim();
      if (!userId || !email || !passwordHash || !passwordSalt) {
        const error = new Error('Stable id, email and password material are required for activation.');
        error.code = 'AUTH_BRIDGE_USER_INPUT_INVALID';
        throw error;
      }

      const existingById = beatGalerUsersById.get(userId) || null;
      if (existingById) {
        if (normalizeEmail(existingById.email) !== email) {
          const error = new Error('Stable user id already exists with a different email.');
          error.code = 'AUTH_BRIDGE_USER_ID_CONFLICT';
          throw error;
        }
        return {
          created: false,
          userId: existingById.id,
          username: existingById.username,
          storageReady: Boolean(existingById.storageChatId),
        };
      }

      const emailOwner = findUserByEmail(email);
      if (emailOwner && String(emailOwner.id) !== userId) {
        const error = new Error('Email already belongs to another BeatGaler user.');
        error.code = 'AUTH_BRIDGE_EMAIL_CONFLICT';
        throw error;
      }

      let username = normalizeBeatGalerUsername(input.username || '');
      if (!username) username = generateBeatGalerHandle(input.usernameBase);
      if (!validBeatGalerUsername(username)) {
        const error = new Error('Activation username is invalid.');
        error.code = 'AUTH_BRIDGE_USERNAME_INVALID';
        throw error;
      }
      const usernameOwner = beatGalerUsers.get(username);
      if (usernameOwner && String(usernameOwner.id) !== userId) {
        const error = new Error('Activation username is already owned by another user.');
        error.code = 'AUTH_BRIDGE_USERNAME_CONFLICT';
        throw error;
      }

      const user = {
        id: userId,
        username,
        usernameSource: String(input.usernameSource || 'beatgaler'),
        email,
        passwordSalt,
        passwordHash,
        createdAt: Number(input.createdAt || Date.now()),
        storageChatId: input.storageChatId == null ? null : String(input.storageChatId),
        storageChatTitle: input.storageChatTitle || null,
        storageCreatedAt: input.storageCreatedAt || null,
        providers: input.providers && typeof input.providers === 'object' ? input.providers : {},
      };
      ensurePlanState(user, { newAccount: false });
      beatGalerUsers.set(username, user);
      beatGalerUsersById.set(user.id, user);
      saveAuthData();
      return { created: true, userId: user.id, username: user.username, storageReady: Boolean(user.storageChatId) };
    },

    adoptAuthoritativeUser(input = {}) {
      const userId = String(input.id || '').trim();
      const email = normalizeEmail(input.email);
      const passwordHash = String(input.passwordHash || '').trim();
      const passwordSalt = String(input.passwordSalt || '').trim();
      if (!userId || !email || !passwordHash || !passwordSalt) {
        throw Object.assign(new Error('Stable id, email and password material are required.'), { code: 'AUTH_BRIDGE_USER_INPUT_INVALID' });
      }

      const current = beatGalerUsersById.get(userId) || null;
      if (!current) return this.adoptOrCreatePasswordUser(input);
      if (normalizeEmail(current.email) && normalizeEmail(current.email) !== email) {
        throw Object.assign(new Error('Stable user id already exists with a different email.'), { code: 'AUTH_BRIDGE_USER_ID_CONFLICT' });
      }

      const nextUsername = normalizeBeatGalerUsername(input.username || current.username);
      if (!nextUsername || !validBeatGalerUsername(nextUsername)) {
        throw Object.assign(new Error('Authoritative username is invalid.'), { code: 'AUTH_BRIDGE_USERNAME_INVALID' });
      }
      const usernameOwner = beatGalerUsers.get(nextUsername);
      if (usernameOwner && String(usernameOwner.id) !== userId) {
        throw Object.assign(new Error('Authoritative username is already owned by another local user.'), { code: 'AUTH_BRIDGE_USERNAME_CONFLICT' });
      }
      const previousUsername = normalizeBeatGalerUsername(current.username);
      if (previousUsername && previousUsername !== nextUsername && beatGalerUsers.get(previousUsername)?.id === userId) {
        beatGalerUsers.delete(previousUsername);
      }

      current.username = nextUsername;
      current.usernameSource = String(input.usernameSource || current.usernameSource || 'beatgaler');
      current.email = email;
      current.passwordHash = passwordHash;
      current.passwordSalt = passwordSalt;
      if (input.createdAt != null) current.createdAt = Number(input.createdAt) || current.createdAt;
      if (input.storageChatId != null) current.storageChatId = String(input.storageChatId);
      if (input.storageChatTitle != null) current.storageChatTitle = input.storageChatTitle;
      if (input.storageCreatedAt != null) current.storageCreatedAt = input.storageCreatedAt;
      beatGalerUsers.set(nextUsername, current);
      return { userId: current.id, username: current.username, storageReady: Boolean(current.storageChatId) };
    },

    userState(userId) {
      const user = beatGalerUsersById.get(String(userId || '')) || null;
      if (!user) return null;
      return {
        userId: user.id,
        username: user.username,
        email: user.email || null,
        storageReady: Boolean(user.storageChatId),
        storageChatId: user.storageChatId || null,
        storageChatTitle: user.storageChatTitle || null,
      };
    },

    async ensureStorage(userId) {
      const user = beatGalerUsersById.get(String(userId || '')) || null;
      if (!user) throw Object.assign(new Error('Activation user is not loaded in this process.'), { code: 'AUTH_BRIDGE_USER_NOT_LOADED' });
      await ensureUserStorage(user);
      return this.userState(user.id);
    },

    async bindInstallation(userId, installationId) {
      const user = beatGalerUsersById.get(String(userId || '')) || null;
      if (!user) throw Object.assign(new Error('Activation user is not loaded in this process.'), { code: 'AUTH_BRIDGE_USER_NOT_LOADED' });
      await bindInstallationToBeatGalerUser(user, String(installationId || ''));
      return true;
    },

    createSession(userId) {
      const user = beatGalerUsersById.get(String(userId || '')) || null;
      if (!user) throw Object.assign(new Error('Activation user is not loaded in this process.'), { code: 'AUTH_BRIDGE_USER_NOT_LOADED' });
      return createAuthSession(user.id);
    },

    async publicPayload(userId, token) {
      const user = beatGalerUsersById.get(String(userId || '')) || null;
      if (!user) throw Object.assign(new Error('Activation user is not loaded in this process.'), { code: 'AUTH_BRIDGE_USER_NOT_LOADED' });
      return accountPublicPayload(user, token);
    },
  });
}

module.exports = { createIdentityBridge };
