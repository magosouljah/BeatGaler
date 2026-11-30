'use strict';

// X111: lápida durable de cuenta borrada en PostgreSQL (`account_tombstones`, migración 0043).
// `record` vuelve solo tras el COMMIT: quien responde al cliente lo espera. Las lecturas propagan cualquier error
// para que quien consulta deniegue el acceso (fallo cerrado), nunca lo trate como «no borrada».
const SOURCES = new Set(['ACCOUNT_DELETE', 'LEGACY_STATE_FILE']);

function deletedAtValue(value) {
  const date = value instanceof Date ? value : new Date(typeof value === 'number' ? value : String(value || ''));
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function createPostgresAccountTombstones(pool) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new Error('Account tombstones require PostgreSQL.');
  }

  async function record(userId, { receiptId = null, deletedAt, source = 'ACCOUNT_DELETE' } = {}) {
    const id = String(userId || '');
    if (!id) throw new Error('Account tombstone requires a user id.');
    if (!SOURCES.has(source)) throw new Error(`Unsupported account tombstone source: ${source}`);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Una lápida es permanente: la primera gana y nunca se reescribe.
      await client.query(`INSERT INTO account_tombstones(user_id,receipt_id,source,deleted_at)
        VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO NOTHING`,
      [id, receiptId == null ? null : String(receiptId), source, deletedAtValue(deletedAt)]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function deletedAmong(userIds) {
    const ids = [...new Set((userIds || []).map(String).filter(Boolean))];
    if (!ids.length) return [];
    const { rows } = await pool.query('SELECT user_id FROM account_tombstones WHERE user_id=ANY($1::text[])', [ids]);
    return rows.map(row => String(row.user_id));
  }

  async function listDeleted() {
    const { rows } = await pool.query('SELECT user_id FROM account_tombstones');
    return rows.map(row => String(row.user_id));
  }

  return Object.freeze({ record, deletedAmong, listDeleted });
}

module.exports = { createPostgresAccountTombstones };
