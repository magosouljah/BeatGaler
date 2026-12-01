'use strict';

const { requireRowCount, userWitness } = require('./identity-transaction');

const TRANSACTION_ERRORS = [
  'IDENTITY_COMMIT_INDETERMINATE', 'IDENTITY_TX_ABORTED', 'IDENTITY_TX_TIMEOUT', 'IDENTITY_TX_UNAVAILABLE',
];

function failure(code) {
  // PostgreSQL details can contain identifiers and credential values.
  return Object.assign(new Error(code), { code });
}

function createUserCommand(transactions, unavailable, allowed = []) {
  const commandErrors = new Set([...TRANSACTION_ERRORS, ...allowed]);

  // After an uncertain COMMIT, the witness transaction must also `confirm` what the command promises to its caller.
  async function command(userId, { credential, missingUser, onTombstone, confirm }, work) {
    let result;
    const witness = userWitness(userId);
    const readCommandId = witness.read;
    if (confirm) {
      witness.read = async tx => {
        const id = await readCommandId(tx);
        return id === tx.commandId && await confirm(tx, result) ? id : null;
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
        // Only a caller without a credential check can handle a tombstone as work under this lock.
        if (rowCount !== 1 && (!onTombstone || credential !== undefined)) return missingUser(tx);

        result = await (rowCount === 1 ? work : onTombstone)(tx);
        requireRowCount(await tx.query('UPDATE users SET identity_command_id = $2 WHERE id = $1',
          [userId, tx.commandId]), 1);
        return result;
      }, { witness });
    } catch (error) {
      throw failure(commandErrors.has(error?.code) ? error.code : unavailable);
    }
  }

  return command;
}

module.exports = { createUserCommand, failure };
