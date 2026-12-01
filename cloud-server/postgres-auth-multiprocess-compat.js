'use strict';

const { buildLegacyRows } = require('./legacy-import-executor');
const { assertWithoutVaults } = require('./identity-store');
const {
  loadAuthSnapshot,
  encryptionCallbacks,
} = require('./postgres-control-plane-runtime');

const SECRET_KEY_VERSION_COLUMN = ['secret', 'key', 'version'].join('_');

function clone(value) {
  return JSON.parse(JSON.stringify(value || { users: [] }));
}

function setOf(rows, key) {
  return new Set((rows || []).map(row => String(row?.[key] || '')).filter(Boolean));
}

function removedKeys(previousRows, currentRows, key) {
  const current = setOf(currentRows, key);
  return [...setOf(previousRows, key)].filter(value => !current.has(value));
}

function changedRows(previousRows, currentRows, key, json = JSON.stringify) {
  const previous = new Map((previousRows || []).map(row => [String(row[key]), row]));
  return (currentRows || []).filter(row => json(previous.get(String(row[key]))) !== json(row));
}

// M7.4c: serialización memorizada por objeto fila, solo para filas internas del flush (buildLegacyRows de este módulo o el memo
// del instalador), que nadie muta. Mismo texto que JSON.stringify; las filas de llamadas externas a changedRows no la usan.
const rowJsonCache = new WeakMap();
function cachedRowJson(row) {
  if (row === null || typeof row !== 'object') return JSON.stringify(row);
  let text = rowJsonCache.get(row);
  if (text === undefined) { text = JSON.stringify(row); rowJsonCache.set(row, text); }
  return text;
}

function legacyRows(auth) {
  return buildLegacyRows(auth || { users: [] }, { includeEntitlements: false, includeProviders: false });
}

function changedColumns(previous, current, columns) {
  return columns.filter(column => JSON.stringify(previous?.[column]) !== JSON.stringify(current?.[column]));
}

// `rows.previous`/`rows.current` (M7.4c, internos): filas ya construidas por el instalador para estos mismos objetos.
function authSnapshotDelta(previousAuth, currentAuth, rows = {}) {
  const previous = rows.previous || legacyRows(previousAuth);
  const current = rows.current || legacyRows(currentAuth);
  return {
    removed_mfa: removedKeys(previous.mfa, current.mfa, 'id'),
    previous,
    current,
  };
}

async function deleteIds(client, table, column, values) {
  if (!values.length) return 0;
  const result = await client.query(`DELETE FROM ${table} WHERE ${column}=ANY($1::text[])`, [values]);
  return Number(result.rowCount || 0);
}

async function mergeAuthSnapshotDelta(pool, currentAuth, cryptoConfig, previousAuth, options = {}) {
  const delta = authSnapshotDelta(previousAuth, currentAuth, { previous: options.previousRows, current: options.currentRows });
  const rows = delta.current;
  const internal = Boolean(options.previousRows && options.currentRows);
  const changed = (previousRows, currentRows, key) => changedRows(previousRows, currentRows, key, internal ? cachedRowJson : JSON.stringify);
  const encrypt = encryptionCallbacks(cryptoConfig).encrypt;

  async function apply(client) {
    const previousUsers = new Map(delta.previous.users.map(row => [String(row.id), row]));
    for (const row of changed(delta.previous.users, rows.users, 'id')) {
      const previous = previousUsers.get(String(row.id));
      if (!previous) {
        await client.query(`INSERT INTO users(id,username,username_source,email,password_hash,password_hash_algorithm,password_salt,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()) ON CONFLICT(id) DO NOTHING`,
        [row.id,row.username,row.username_source,row.email,row.password_hash,row.password_hash_algorithm,row.password_salt,row.created_at]);
        continue;
      }
      const columns = changedColumns(previous, row, ['username','username_source','email','password_hash','password_hash_algorithm','password_salt']);
      if (!columns.length) continue;
      const values = columns.map(column => row[column]);
      await client.query(`UPDATE users SET ${columns.map((column, index) => `${column}=$${index + 2}`).join(',')},updated_at=now() WHERE id=$1`, [row.id, ...values]);
    }

    // The identity store supplies provider writes explicitly. Sharing the transaction keeps
    // the user FK, rollback and quarantine retry in their original order.
    if (options.writeIdentityRows) await options.writeIdentityRows(client);

    await deleteIds(client, 'mfa_factors', 'id', delta.removed_mfa);
    for (const row of changed(delta.previous.mfa, rows.mfa, 'id')) {
      const encrypted = encrypt(row.plaintext_secret, { aad: `mfa:${row.user_id}:totp` });
      await client.query(`INSERT INTO mfa_factors(id,user_id,factor_type,secret_ciphertext,secret_nonce,${SECRET_KEY_VERSION_COLUMN},enabled)
        VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(id) DO UPDATE SET user_id=EXCLUDED.user_id,factor_type=EXCLUDED.factor_type,
          secret_ciphertext=EXCLUDED.secret_ciphertext,secret_nonce=EXCLUDED.secret_nonce,
          ${SECRET_KEY_VERSION_COLUMN}=EXCLUDED.${SECRET_KEY_VERSION_COLUMN},enabled=EXCLUDED.enabled`,
      [row.id,row.user_id,row.factor_type,encrypted.ciphertext,encrypted.nonce,encrypted.keyVersion,row.enabled]);
    }
  }

  const quarantined = options.flushVaults
    ? await options.flushVaults(pool, changed(delta.previous.vaults, rows.vaults, 'user_id'), apply)
    : await flushDelta(pool, apply);
  return {
    users: rows.users.length,
    mfa: rows.mfa.length,
    vaults: rows.vaults.length,
    removed_mfa: delta.removed_mfa.length,
    quarantined,
  };
}

async function flushDelta(pool, apply) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await apply(client);
    await client.query('COMMIT');
    return [];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth = null } = {}) {
  if (!runtime || typeof runtime.enqueue !== 'function' || typeof runtime.flush !== 'function') {
    throw new Error('PostgreSQL auth delta compatibility requires PostgresControlPlaneRuntime.');
  }
  if (!pool || typeof pool.connect !== 'function') throw new Error('PostgreSQL auth delta compatibility requires a pool.');
  if (runtime.__beatgalerMultiprocessAuthDeltaInstalled) return runtime;

  let desired = clone(initialAuth || await loadAuthSnapshot(pool, runtime.cryptoConfig));
  runtime.__beatgalerMultiprocessAuthDeltaInstalled = true;
  // M7.4c: filas `current` del último flush CONFIRMADO, atadas a la identidad de su objeto base (`captured`, privado e
  // inmutable). Solo sustituyen a buildLegacyRows(previous) cuando `previous` ES ese objeto; un fallo las anula. Mismas
  // filas que reconstruirlas: buildLegacyRows es función pura del objeto.
  let confirmedRows = null;
  runtime.saveAuthSnapshot = function saveAuthSnapshotDelta(snapshot, writeIdentityRows) {
    assertWithoutVaults(snapshot);
    const captured = clone(snapshot);
    const previous = desired; // Nadie muta `desired`: no hace falta clonarla.
    desired = captured;
    return runtime.enqueue('auth snapshot delta', async () => {
      const memo = confirmedRows;
      confirmedRows = null;
      // Mismo orden que authSnapshotDelta: previas y luego actuales (si ambas fallan, el error es el de las previas).
      const previousRows = memo && memo.base === previous ? memo.rows : legacyRows(previous);
      const currentRows = legacyRows(captured);
      const result = await mergeAuthSnapshotDelta(pool, captured, runtime.cryptoConfig, previous, { previousRows, currentRows, writeIdentityRows });
      confirmedRows = { base: captured, rows: currentRows };
      return result;
    });
  };
  return runtime;
}

module.exports = {
  clone,
  setOf,
  removedKeys,
  changedRows,
  authSnapshotDelta,
  deleteIds,
  mergeAuthSnapshotDelta,
  installMultiprocessAuthSnapshotCompatibility,
};
