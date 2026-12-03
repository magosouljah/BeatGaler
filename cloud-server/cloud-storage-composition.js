'use strict';

// E5 · P10 (unión 2, U1): the single user-storage lifecycle (MASTER private group per user) over the vaults of the
// account authority. Moved out of server-core so A (ensureVault) and B (ensureProviderVault) provision through the same
// instance, and server-core keeps no account state.

const { createPrivateUserStorageGroup, ensurePrivateUserStorageBotAbsent, verifyPrivateUserStorageGroup } =
  require('./master-storage');
const { createUserStorageLifecycle } = require('./user-storage-lifecycle');

function botApiChatIdFromStored(value) {
  const text = String(value || '').trim();
  if (!/^-100\d+$/.test(text)) throw new Error('Invalid Telegram storage chat id.');
  const numeric = Number(text);
  if (!Number.isSafeInteger(numeric)) throw new Error('Telegram storage chat id is outside JavaScript safe integer range.');
  return numeric;
}

// Direct V4.2: MASTER creates NO index; the first Direct session creates it.
async function ensureEmptyIndexForStorage() {
  return null;
}

function createCloudStorage({ vaults, env = {}, logger = console } = {}) {
  return createUserStorageLifecycle({
    validateStoredChatId: botApiChatIdFromStored,
    createPrivateUserStorageGroup: input => createPrivateUserStorageGroup(input),
    verifyPrivateUserStorageGroup: input => verifyPrivateUserStorageGroup(input),
    ensurePrivateUserStorageBotAbsent: input => ensurePrivateUserStorageBotAbsent(input),
    // Read at call time: tests replace master-storage's readiness on the module.
    masterStorageReady: () => require('./master-storage').masterStorageReady(),
    managerBotUsername: String(env.MANAGER_BOT_USERNAME_1 || env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '').trim(),
    storageGroupLimit: Math.max(1, Math.min(450, Number(env.BEATGALER_MASTER_GROUP_LIMIT || 450))),
    vaults,
    ensureEmptyIndexForStorage,
    logger,
  });
}

module.exports = { botApiChatIdFromStored, createCloudStorage };
