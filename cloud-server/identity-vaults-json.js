'use strict';

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// JSON mode only (development and tests, until E6): the same interface as identity-vaults. The file decides each vault.
// Attempts only live in this process. After a restart, or with a second process, an uncertain creation can be repeated
// and leave a second group. Only PostgreSQL prevents that, so production must never use this adapter.
function createJsonVaults({ readUsers, rebindStorage }) {
  const attempts = new Map(); // user ID -> { attemptId, chatId }
  let save = () => { throw failure('SESSION_AUTHORITY_UNAVAILABLE'); };

  function vaultOf(user) {
    if (!user?.storageChatId) return null;
    return {
      telegram_chat_id: String(user.storageChatId),
      title: user.storageChatTitle ?? null,
      created_at: user.storageCreatedAt ? new Date(user.storageCreatedAt) : null,
    };
  }

  function find(userId) {
    const users = readUsers();
    const user = users.find(entry => String(entry?.id || '') === userId);
    if (!user) throw failure('SESSION_INVALID');
    return { users, user, vault: vaultOf(user), attempt: attempts.get(userId) };
  }

  return Object.freeze({
    vaultOf,
    onAssign(write) { save = write; },
    operations: Object.freeze({
      async read(userId) {
        return vaultOf(readUsers().find(entry => String(entry?.id || '') === userId));
      },
      async flush() {},
      async begin({ userId, attemptId, limit }) {
        const { users, vault, attempt } = find(userId);
        if (vault) return { status: 'assigned', vault };
        if (attempt) return { status: 'pending' };
        const occupied = new Set([...users.filter(vaultOf).map(user => String(user.id)), ...attempts.keys()]);
        if (occupied.size >= limit) return { status: 'full' };
        attempts.set(userId, { attemptId, chatId: null });
        return { status: 'create' };
      },
      async assign({ userId, chatId, title, createdAt, attemptId }) {
        const { users, vault, attempt } = find(userId);
        if (attemptId !== undefined) {
          if (attempt?.attemptId !== attemptId || (attempt.chatId ?? chatId) !== chatId) throw failure('IDENTITY_TX_ABORTED');
          attempt.chatId = chatId;
        }
        if (vault?.telegram_chat_id === chatId) return { status: 'assigned', vault };
        if (vault || users.some(other => vaultOf(other)?.telegram_chat_id === chatId)) return { status: 'conflict' };
        rebindStorage(save({ userId, chatId, title, createdAt }));
        return { status: 'assigned', vault: find(userId).vault };
      },
      async cancel({ userId, attemptId }) {
        const { vault, attempt } = find(userId);
        return !vault && attempt?.attemptId === attemptId && attempt.chatId === null && attempts.delete(userId);
      },
    }),
  });
}

module.exports = { createJsonVaults };
