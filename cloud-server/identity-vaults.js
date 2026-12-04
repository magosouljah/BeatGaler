'use strict';

const { createUserCommand, failure } = require('./identity-command');
const { requireRowCount } = require('./identity-transaction');
const { deterministicId } = require('./identity-primitives');
const { ADMISSION_ERRORS, admitBegin, lockCapacity } = require('./identity-admission');

const INVALID = 'SESSION_INVALID';
const UNAVAILABLE = 'SESSION_AUTHORITY_UNAVAILABLE';
const ABORTED = 'IDENTITY_TX_ABORTED';
// The only text of each chat that every reader accepts: PostgreSQL compares chats as text, and others as numbers.
const CHAT = /^-100[1-9][0-9]*$/;
const VAULT_FIELDS = 'v.telegram_chat_id, v.title, v.created_at';
const LIVE_VAULT = `SELECT ${VAULT_FIELDS} FROM vaults AS v WHERE v.user_id = $1
  AND NOT EXISTS (SELECT 1 FROM account_tombstones AS t WHERE t.user_id = v.user_id)`;
const BEGIN_STATE = `SELECT ${VAULT_FIELDS}, c.attempt_id,
    (SELECT count(*) FROM (SELECT user_id FROM vaults UNION SELECT user_id FROM vault_creations) AS occupied) AS occupied
  FROM (VALUES ($1::text)) AS requested(user_id)
  LEFT JOIN vaults AS v USING (user_id) LEFT JOIN vault_creations AS c USING (user_id)`;
const ATTEMPT = 'SELECT attempt_id, created_chat_id FROM vault_creations WHERE user_id = $1';
const ASSIGN_STATE = `SELECT ${VAULT_FIELDS},
    (SELECT user_id FROM vaults WHERE telegram_chat_id = $2 AND user_id <> $1) AS other_owner
  FROM (VALUES ($1::text)) AS requested(user_id) LEFT JOIN vaults AS v USING (user_id)`;
const CANCELLABLE = `user_id = $1 AND attempt_id = $2 AND created_chat_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM vaults WHERE user_id = $1)`;

function invalidSession() {
  throw failure(INVALID);
}

function checkUser(userId) {
  if (typeof userId !== 'string' || !userId || userId.includes('\0')) invalidSession();
}

function checkAttempt(attemptId) {
  if (typeof attemptId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(attemptId)) {
    throw failure(ABORTED);
  }
}

function vaultFrom({ telegram_chat_id, title, created_at }) {
  return { telegram_chat_id, title, created_at };
}

async function readAttempt(tx, userId) {
  return (await tx.query(ATTEMPT, [userId])).rows[0];
}

async function recordChat(tx, { userId, attemptId, chatId }) {
  if (attemptId === undefined) return;
  requireRowCount(await tx.query(`UPDATE vault_creations SET created_chat_id = $3
    WHERE user_id = $1 AND attempt_id = $2 AND (created_chat_id IS NULL OR created_chat_id = $3)`,
  [userId, attemptId, chatId]), 1);
}

// Attempts can be lost when the database is restored, and an account without one could then get a second group. So
// creating stays closed until an operator opens it. Reading and adopting always work.
function createIdentityVaults({ pool, transactions, creationOpen = false }) {
  const command = createUserCommand(transactions, UNAVAILABLE, [INVALID, ...ADMISSION_ERRORS]);

  async function read(userId) {
    checkUser(userId);
    try {
      return (await pool.query(LIVE_VAULT, [userId])).rows[0] ?? null;
    } catch {
      throw failure(UNAVAILABLE);
    }
  }

  async function begin(input) {
    const { userId, attemptId, limit, admission, leaseMs } = input ?? {};
    checkUser(userId);
    checkAttempt(attemptId);
    if (!Number.isSafeInteger(limit) || limit < 1) throw failure(ABORTED);
    // E5 §4.3 (FASE2 punto 8): the admission is mandatory. Without one nothing is read and Telegram is never authorized.
    if (admission === undefined || admission === null) throw failure('IDENTITY_INPUT_INVALID');

    const confirm = async (tx, result) => result.status !== 'create'
      || (await readAttempt(tx, userId))?.attempt_id === attemptId;
    return command(userId, { missingUser: invalidSession, confirm }, async tx => {
      // E5 §4.3: a closed admission proves the actor before Telegram may be asked to create.
      await admitBegin(tx, { userId, admission, leaseMs });
      // User lock and fresh tombstone check come first. Read capacity in a new statement after this wait.
      // E5 §3.2: the capacity is the two-integer key (2, 0), the last shared lock of a vault command.
      await lockCapacity(tx);
      const [state] = requireRowCount(await tx.query(BEGIN_STATE, [userId]), 1).rows;
      if (state.telegram_chat_id !== null) return { status: 'assigned', vault: vaultFrom(state) };
      // Elapsed time cannot prove that an uncertain send failed. Assignment preserves the attempt as evidence.
      if (state.attempt_id !== null) return { status: 'pending' };
      if (Number(state.occupied) >= limit) return { status: 'full' };
      if (creationOpen !== true) return { status: 'closed' };
      requireRowCount(await tx.query('INSERT INTO vault_creations (user_id, attempt_id) VALUES ($1, $2)',
        [userId, attemptId]), 1);
      // Only this insertion, acknowledged or witnessed for this command AND UUID, grants permission to send.
      return { status: 'create' };
    });
  }

  async function assign(input) {
    const { userId, chatId, title = null, createdAt, attemptId } = input ?? {};
    checkUser(userId);
    if (attemptId !== undefined) checkAttempt(attemptId);
    if (typeof chatId !== 'string' || !CHAT.test(chatId) || !Number.isSafeInteger(Number(chatId))
        || (title !== null && typeof title !== 'string')) throw failure(ABORTED);
    const date = typeof createdAt === 'number' ? new Date(createdAt) : createdAt;
    if (date !== undefined && (!(date instanceof Date) || !Number.isFinite(date.getTime()))) throw failure(ABORTED);
    const evidence = { userId, attemptId, chatId };
    const state = async tx => requireRowCount(await tx.query(ASSIGN_STATE, [userId, chatId]), 1).rows[0];
    const onTombstone = async tx => {
      if (attemptId === undefined) invalidSession();
      await recordChat(tx, evidence);
      return { status: 'deleted' };
    };
    const confirm = async (tx, result) => {
      if (attemptId !== undefined) {
        const attempt = await readAttempt(tx, userId);
        if (attempt?.attempt_id !== attemptId || attempt.created_chat_id !== chatId) return false;
      }
      if (result.status === 'deleted') return true; // The write and the user witness confirm the evidence.
      const current = await state(tx);
      if (result.status === 'assigned') {
        return current.telegram_chat_id === result.vault.telegram_chat_id && current.title === result.vault.title
          && current.created_at?.getTime() === result.vault.created_at.getTime();
      }
      return current.telegram_chat_id === result.chat && (result.chat !== null || current.other_owner === result.otherOwner);
    };
    // A legacy flush failure (possibly another user's) must not block recording a group that already exists.
    const result = await command(userId, { missingUser: invalidSession, onTombstone, confirm }, async tx => {
      const { rowCount } = await tx.query(`INSERT INTO vaults
        (id, user_id, telegram_chat_id, title, created_at, index_bootstrap_pending, updated_at)
        VALUES ($1, $2, $3, $4, COALESCE($5, date_trunc('milliseconds', now())), true, now()) ON CONFLICT DO NOTHING`,
      [deterministicId('vlt', userId, chatId), userId, chatId, title || null, date ?? null]);
      if (rowCount !== 0 && rowCount !== 1) throw failure(ABORTED);
      // A unique conflict may have waited for a concurrent writer. The next statement sees its committed vault.
      const current = await state(tx);
      const chat = current.telegram_chat_id;
      if (chat === null && current.other_owner === null) throw failure(ABORTED);
      await recordChat(tx, evidence);
      return chat === chatId
        ? { status: 'assigned', vault: vaultFrom(current) }
        : { status: 'conflict', chat, otherOwner: current.other_owner };
    });
    // Throw only after acknowledged or witnessed COMMIT, so the tombstone cannot roll back the evidence.
    if (result.status === 'deleted') invalidSession();
    return result.status === 'assigned' ? { status: result.status, vault: result.vault } : { status: result.status };
  }

  async function cancel(input) {
    const { userId, attemptId } = input ?? {};
    checkUser(userId);
    checkAttempt(attemptId);
    const values = [userId, attemptId];
    const confirm = async (tx, deleted) => deleted
      ? (await readAttempt(tx, userId))?.attempt_id !== attemptId
      : (await tx.query(`SELECT 1 FROM vault_creations WHERE ${CANCELLABLE}`, values)).rowCount === 0;
    const remove = async tx => {
      const { rowCount } = await tx.query(`DELETE FROM vault_creations WHERE ${CANCELLABLE}`, values);
      if (rowCount !== 0 && rowCount !== 1) throw failure(ABORTED);
      return rowCount === 1;
    };
    // The caller proves that this attempt sent nothing, or that Telegram rejected it, and that its begin has settled.
    return command(userId, { missingUser: invalidSession, onTombstone: remove, confirm }, remove);
  }

  return { read, begin, assign, cancel };
}

module.exports = { createIdentityVaults };
