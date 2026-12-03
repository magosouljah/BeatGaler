'use strict';

// E4c: la carga del proceso no contiene vaults (la del corte, sí) y la creación está cerrada salvo que se abra de forma
// explícita. Usa el arranque real de la autoridad sobre un doble de `pg.Pool`. Proceso propio: instala los parches de fs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-vault-startup-'));
process.env.BEATGALER_STATE_DIR = stateDir;
process.on('exit', () => fs.rmSync(stateDir, { recursive: true, force: true }));
const { prepareControlPlaneCutover } = require('../control-plane-cutover-runtime');
const { loadAuthSnapshot } = require('../postgres-control-plane-runtime');

const key = Buffer.alloc(32, 7);
const snapshot = 'a'.repeat(64);
const user = { id: 'usr_startup', username: 'startup#0001', email: 'startup@example.test', created_at: new Date(1) };
const vault = { id: 'vlt_1', user_id: user.id, telegram_chat_id: '-1001234567890', title: 'Vault', created_at: new Date(7) };

function createPool() {
  const pool = createSessionPoolDouble();
  const { query } = pool;
  pool.query = async (sql, values) => {
    if (sql.startsWith('SELECT snapshot_sha256')) return { rows: [{ snapshot_sha256: snapshot, state: 'READY' }] };
    if (sql.startsWith('SELECT * FROM users')) return { rows: [user] };
    if (sql.startsWith('SELECT * FROM vaults')) return { rows: [vault] };
    if (sql.startsWith('SELECT * FROM') || sql.startsWith('SELECT payload')) return { rows: [] };
    return query(sql, values);
  };
  return pool;
}

test('la carga del proceso quita el vault; loadAuthSnapshot lo conserva para el corte', async t => {
  t.mock.method(console, 'warn', () => {});
  const pool = createPool();
  const { users: [loaded] } = await loadAuthSnapshot(pool, { key, keyVersion: 1 });
  assert.deepEqual([loaded.storageChatId, loaded.storageChatTitle, loaded.storageCreatedAt], [vault.telegram_chat_id, 'Vault', 7]);
  const cutover = await start(pool);
  const { storageChatId: _chat, storageChatTitle: _title, storageCreatedAt: _created, ...expected } = loaded;
  assert.deepEqual(cutover.readIdentity().userById(user.id), expected);
  const [visible] = JSON.parse(fs.readFileSync(path.join(stateDir, 'accounts-data.json'), 'utf8')).users;
  assert.deepEqual(visible, expected);
  assert.equal('writeIdentityVault' in cutover, false);
});

function start(pool, env = {}) {
  return prepareControlPlaneCutover({ pool, env: {
    BEATGALER_POSTGRES_ENABLED: 'true', BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres',
    BEATGALER_POSTGRES_CUTOVER_SNAPSHOT_SHA256: snapshot, BEATGALER_SECRET_ENVELOPE_KEY_B64: key.toString('base64'), ...env,
  } });
}

test('solo BEATGALER_VAULT_CREATION=open permite crear; cerrada, se avisa sin datos y adoptar funciona', async t => {
  for (const value of [undefined, '', 'true', '1', 'OPEN', ' open', 'closed', 'open']) {
    const { mock } = t.mock.method(console, 'warn', () => {});
    const pool = createPool();
    const { vaultCreationOpen, identitySessions: { vaults } } = await start(pool, value === undefined ? {} : { BEATGALER_VAULT_CREATION: value });
    const warnings = mock.calls.map(call => call.arguments);
    mock.restore();
    const open = value === 'open';
    assert.equal(vaultCreationOpen, open, 'el arranque registra el mismo estado que aplica begin');
    assert.deepEqual(warnings, open ? [] : [['[storage] vault creation is closed: existing vaults and groups still work.']]);
    // E5 §4.3: begin exige admisión; aquí, una sesión viva del usuario en el doble.
    const sessionHash = 'd'.repeat(64);
    pool.rows.set(sessionHash, { session_key_hash: sessionHash, user_id: user.id, created_at: Date.now(), expires_at: Date.now() + 60_000 });
    const input = { userId: user.id, attemptId: '12345678-abcd-4abc-8abc-123456789abc', limit: 450,
      admission: { kind: 'account', proof: { sessionHash } } };
    assert.equal((await vaults.begin(input)).status, open ? 'create' : 'closed', String(value));
    assert.equal(pool.attempts.size, open ? 1 : 0);
    assert.equal((await vaults.assign({ userId: user.id, chatId: '-1009' })).status, 'assigned');
    assert.equal((await vaults.read(user.id)).telegram_chat_id, '-1009');
  }
});
