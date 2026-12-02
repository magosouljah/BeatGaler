'use strict';

// Comando de operador que cierra todas las sesiones (scripts/close-all-sessions.cjs) contra PostgreSQL real, con las
// migraciones. Usa la base efímera verificada por run-cloud-tests.mjs.
// Comprueba: sin --execute no cambia nada; con él borra solo auth_sessions y revoca solo las capacidades vivas de esas
// sesiones; repetirlo no cambia nada.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { closeAllSessions, REASON } = require('../scripts/close-all-sessions.cjs');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');


async function snapshot(pool) {
  const rows = async sql => (await pool.query(sql)).rows;
  return {
    users: await rows('SELECT id FROM users ORDER BY id'),
    sessions: await rows('SELECT session_key_hash,user_id FROM auth_sessions ORDER BY session_key_hash'),
    capabilities: await rows('SELECT capability_hash,status,revoke_reason,revoked_at IS NOT NULL AS revoked FROM direct_capabilities ORDER BY capability_hash'),
  };
}

async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 2 });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'close-sessions-'));
  try {
    await applyMigrations(pool);

    for (const id of ['usr_a', 'usr_b']) await pool.query("INSERT INTO users(id,username,username_source) VALUES($1,$1,'beatgaler')", [id]);
    const sessions = ['a-1', 'a-2', 'b-1'].map(token => sha256(token));
    for (const [index, hash] of sessions.entries()) {
      await pool.query("INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at) VALUES($1,$2,now(),now()+interval '1 day')",
        [hash, index < 2 ? 'usr_a' : 'usr_b']);
    }
    // Capacidades: dos vivas de sesiones existentes, una ya consumida de una de ellas y una viva de una sesión que no está.
    const capability = async (label, sessionHash, status) => pool.query(`INSERT INTO direct_capabilities(
        capability_hash,internal_operation_id,user_id,tenant_id,installation_id,auth_session_hash,session_id,generation,vault_scope,
        operation_type,object_scope,status,issued_at,expires_at,authorized_at,consumed_at)
      VALUES($1,$2,'usr_a','usr_a','install-a',$3,'ses-a',1,'scope','upload_beat','{}'::jsonb,$4,now(),now()+interval '1 hour',
        CASE WHEN $4 IN ('AUTHORIZED','CONSUMED') THEN now() END, CASE WHEN $4='CONSUMED' THEN now() END)`,
    [sha256(`cap-${label}`), `op-${label}`, sessionHash, status]);
    await capability('viva', sessions[0], 'ACTIVE');
    await capability('autorizada', sessions[1], 'AUTHORIZED');
    await capability('consumida', sessions[0], 'CONSUMED');
    await capability('ajena', sha256('otra-sesion'), 'ACTIVE');
    const before = await snapshot(pool);

    const counted = await closeAllSessions(pool, { dataDir: stateDir });
    assert.deepEqual(counted, { DRY_RUN: true, STATE_FILE_FOUND: false, SESSIONS_FOUND: 3, LOCAL_ALREADY_REVOKED: 0, SESSIONS_CLOSED: 0 });
    assert.deepEqual(await snapshot(pool), before, 'sin --execute no cambia PostgreSQL');
    assert.equal(fs.existsSync(path.join(stateDir, 'session-security-state.json')), false, 'ni el estado local');

    const closed = await closeAllSessions(pool, { dataDir: stateDir, execute: true });
    assert.deepEqual(closed, { DRY_RUN: false, STATE_FILE_FOUND: false, SESSIONS_FOUND: 3, LOCAL_ALREADY_REVOKED: 0, SESSIONS_CLOSED: 3 });
    const after = await snapshot(pool);
    assert.deepEqual(after.sessions, [], 'no queda ninguna sesión');
    assert.deepEqual(after.users, before.users, 'las cuentas no cambian');
    const status = Object.fromEntries(after.capabilities.map(row => [row.capability_hash, [row.status, row.revoke_reason, row.revoked]]));
    assert.deepEqual(status, {
      [sha256('cap-viva')]: ['REVOKED', REASON, true],
      [sha256('cap-autorizada')]: ['REVOKED', REASON, true],
      [sha256('cap-consumida')]: ['CONSUMED', null, false],
      [sha256('cap-ajena')]: ['ACTIVE', null, false],
    }, 'solo las capacidades vivas de esas sesiones');
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'session-security-state.json'), 'utf8'));
    assert.deepEqual(state.revoked_session_hashes.filter(hash => sessions.includes(hash)).sort(), [...sessions].sort(), 'revocadas en el estado local');

    const again = await closeAllSessions(pool, { dataDir: stateDir, execute: true });
    assert.deepEqual(again, { DRY_RUN: false, STATE_FILE_FOUND: true, SESSIONS_FOUND: 0, LOCAL_ALREADY_REVOKED: 0, SESSIONS_CLOSED: 0 });
    assert.deepEqual(await snapshot(pool), after, 'repetirlo no cambia nada');
    console.log('close-all-sessions-postgres: PASS');
  } finally {
    await pool?.end().catch(() => {});
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
