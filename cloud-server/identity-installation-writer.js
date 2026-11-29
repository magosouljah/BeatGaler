'use strict';

const { isDeepStrictEqual } = require('node:util');
const { COMPAT_STATE_KEY } = require('./postgres-control-plane-runtime');

function createPostgresInstallationWriter(runtime) {
  return function writeIdentityInstallations(previous, snapshot) {
    const changes = new Map();
    for (const field of Object.keys(snapshot)) {
      const before = previous[field] || {};
      const after = snapshot[field] || {};
      for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const oldValue = Object.hasOwn(before, id) ? before[id] : undefined;
        const value = Object.hasOwn(after, id) ? after[id] : undefined;
        if (!isDeepStrictEqual(oldValue, value)) {
          if (!changes.has(field)) changes.set(field, []);
          changes.get(field).push({ id, oldValue, value });
        }
      }
    }
    if (!changes.size) return;

    return runtime.enqueue('runtime compatibility state', async () => {
      const client = await runtime.pool.connect();
      try {
        await client.query('BEGIN');
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const { rows } = await client.query('SELECT payload FROM runtime_compat_state WHERE state_key=$1', [COMPAT_STATE_KEY]);
          const original = rows[0]?.payload;
          const payload = { ...original };
          for (const [field, edits] of changes) {
            const entries = Object.assign(Object.create(null), payload[field]);
            for (const { id, oldValue, value } of edits) {
              const actual = entries[id];
              if (field === 'linkedAccounts' && actual &&
                  actual.beatgalerAccountId !== oldValue?.beatgalerAccountId &&
                  actual.beatgalerAccountId !== value?.beatgalerAccountId) {
                throw new Error('Installation owner changed during persistence.');
              }
              if (value === undefined) delete entries[id];
              else entries[id] = value;
            }
            payload[field] = entries;
          }
          // READ COMMITTED: if another process changes the payload, reapply only these edits to its committed version.
          const values = [COMPAT_STATE_KEY, JSON.stringify(payload)];
          const result = rows.length
            ? await client.query(`UPDATE runtime_compat_state SET payload=$2::jsonb,updated_at=now()
                WHERE state_key=$1 AND payload=$3::jsonb`, [...values, JSON.stringify(original)])
            : await client.query(`INSERT INTO runtime_compat_state(state_key,payload,updated_at)
                VALUES($1,$2::jsonb,now()) ON CONFLICT(state_key) DO NOTHING`, values);
          if (result.rowCount === 1) {
            await client.query('COMMIT');
            return;
          }
        }
        throw new Error('Runtime compatibility state kept changing during installation persistence.');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });
  };
}

module.exports = { createPostgresInstallationWriter };
