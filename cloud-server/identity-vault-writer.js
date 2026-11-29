'use strict';

const quarantine = require('./catalog/flush-quarantine');

// Vault changes share the auth transaction so a new user's row is present for the FK.
// A rejected native rebind is recorded outside that transaction.
async function flushIdentityVaults(pool, changedVaults, applyIdentityDelta, { excludedUsers = new Set(), retried = false } = {}) {
  const maxQuarantinedUsers = quarantine.DEFAULT_MAX_QUARANTINED_USERS;
  const client = await pool.connect();
  const quarantined = new Set();
  let released = false;
  try {
    // §6.2.2 Cuarentena por usuario antes de BEGIN: los vaults nativos en conflicto salen de la transacción.
    const conflicts = await quarantine.precheckVaultRows(client, changedVaults);
    if (conflicts.length) {
      await quarantine.recordQuarantine(client, conflicts);
      for (const c of conflicts) quarantined.add(c.userId);
    }
    await client.query('BEGIN');
    await applyIdentityDelta(client);
    for (const row of changedVaults) {
      if (quarantined.has(String(row.user_id)) || excludedUsers.has(String(row.user_id))) continue;
      await client.query(`INSERT INTO vaults(id,user_id,telegram_chat_id,title,created_at,index_bootstrap_pending,updated_at)
        VALUES($1,$2,$3,$4,$5,true,now())
        ON CONFLICT(user_id) DO UPDATE SET telegram_chat_id=EXCLUDED.telegram_chat_id,title=EXCLUDED.title,updated_at=now()`,
      [row.id,row.user_id,row.telegram_chat_id,row.title,row.created_at]);
    }

    await client.query('COMMIT');
    const open = quarantined.size ? await quarantine.countOpenQuarantine(client) : 0;
    if (open > maxQuarantinedUsers) {
      throw new quarantine.ControlPlaneFlushHalted(`${open} users quarantined exceeds the threshold ${maxQuarantinedUsers} (STOP-ENV).`, { open, maxQuarantinedUsers });
    }
    return [...quarantined, ...excludedUsers].sort();
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    // §6.2.4 Respaldo del trigger 0027: cuarentena del usuario del DETAIL y un único reintento sin él.
    const triggered = quarantine.triggerQuarantineUser(error);
    if (triggered && !excludedUsers.has(triggered) && !retried) {
      await quarantine.recordQuarantine(client, [{ userId: triggered, field: 'telegram_chat_id', value: `trigger:${error.message}` }]);
      released = true;
      client.release();
      return flushIdentityVaults(pool, changedVaults, applyIdentityDelta,
        { excludedUsers: new Set([...excludedUsers, ...quarantined, triggered]), retried: true });
    }
    if (triggered) throw new quarantine.ControlPlaneFlushHalted(`vault rebind rejected again after one retry (${error.message}).`, { userId: triggered });
    throw error;
  } finally {
    if (!released) client.release();
  }
}

module.exports = { flushIdentityVaults };
