'use strict';

// X111: lápida durable. Comportamiento del ciclo de vida con un almacén doble: el refresco antes de comprobar,
// el fallo cerrado de la lectura, la sincronización al arrancar y el COMMIT del almacén (BEGIN/INSERT/COMMIT).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAccountLifecycleRuntime } = require('../account-lifecycle');
const { createPostgresAccountTombstones } = require('../account-tombstones');
const { sha256String: sha256, accountsDataPath } = require('../auth-helpers');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort, resolveRequest } = require('./helpers/session-fixtures.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beatgaler-account-tombstones-'));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const token = 'x111-session-token';

function runtimeWith(tombstones, { legacy = {}, sessions } = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, 'state-'));
  fs.writeFileSync(accountsDataPath(dataDir), JSON.stringify({
    users: [{ id: 'u1', email: 'one@example.test' }, { id: 'u2', email: 'two@example.test' }],
    sessions: { [sha256(token)]: { userId: 'u1', expiresAt: Date.now() + 60_000 } },
  }));
  if (Object.keys(legacy).length) fs.writeFileSync(path.join(dataDir, 'account-lifecycle-state.json'), JSON.stringify({ tombstones: legacy }));
  return createAccountLifecycleRuntime({ dataDir, env: {}, tombstones, sessions });
}

function gate(runtime, route, req) {
  return new Promise(resolve => {
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); } };
    runtime.api.state.tombstoneGate(route, req, res, () => resolve({ next: true }));
  });
}

test('la puerta refresca el email de login; el resolvedor compartido decide sobre el portador, sin otra consulta', async () => {
  const asked = [];
  const port = createMemorySessionPort();
  port.rows.set(sha256(token), { session_key_hash: sha256(token), user_id: 'u1', expires_at: new Date(Date.now() + 60_000) });
  const sessions = createSessionAuthority(port);
  const tombstones = { async deletedAmong(ids) { asked.push(ids); return ['u1']; }, async record() {}, async listDeleted() { return []; } };
  const runtime = runtimeWith(tombstones, { sessions });
  const bearer = () => ({ method: 'POST', path: '/auth/session', headers: { authorization: 'Bearer ' + token } });
  const signed = await resolveRequest(bearer(), { dataDir: root, sessions });
  assert.deepEqual(await gate(runtime, '/auth/session', signed), { next: true });
  assert.deepEqual(asked, [], 'el resolvedor ya comprobó la lápida del portador');
  assert.equal(runtime.api.session.sessionInfoFromRequest(signed).userId, 'u1');

  assert.deepEqual(await gate(runtime, '/auth/login', { headers: {}, body: { email: 'one@example.test' } }), { next: true });
  assert.deepEqual(asked, [['u1']]);
  assert.equal(runtime.api.state.deletedUserIds.has('u1'), true);
  // Una vez conocida, la lápida rechaza la sesión ya resuelta y las peticiones siguientes.
  assert.equal(runtime.api.session.sessionInfoFromRequest(signed), null);
  assert.equal((await resolveRequest(bearer(), { dataDir: root, sessions })).beatgalerSessionSecurity, null);
  // Ya conocida: no se vuelve a consultar. Otro email de login sí añade a su dueño.
  assert.deepEqual(await gate(runtime, '/auth/login', { headers: {}, body: { email: 'one@example.test' } }), { next: true });
  assert.deepEqual(await gate(runtime, '/auth/login', { headers: {}, body: { email: 'two@example.test' } }), { next: true });
  assert.deepEqual(asked, [['u1'], ['u2']]);
});

test('lectura fallida de la lápida ⇒ 503 AUTH_SERVICE_UNAVAILABLE, sin pasar ni marcar nada', async () => {
  const runtime = runtimeWith({ async deletedAmong() { throw new Error('read failed'); }, async record() {}, async listDeleted() { return []; } });
  assert.deepEqual(await gate(runtime, '/auth/login', { headers: {}, body: { email: 'one@example.test' } }),
    { status: 503, body: { error: 'Authentication service is temporarily unavailable.', code: 'AUTH_SERVICE_UNAVAILABLE' } });
  assert.equal(runtime.api.state.deletedUserIds.size, 0);
  const reset = await new Promise(resolve => {
    const res = { status(code) { this.statusCode = code; return this; }, json(body) { resolve({ status: this.statusCode, body }); } };
    void runtime.api.password.requestPasswordReset({ body: { email: 'one@example.test' } }, res);
  });
  assert.equal(reset.status, 503);
  assert.equal(Object.keys(runtime.api.state.stateSnapshot().tokens).length, 0, 'sin lectura no se emite token de recuperación');
});

test('sin almacén (modo json) la puerta no consulta nada', async () => {
  const runtime = runtimeWith(null);
  assert.deepEqual(await gate(runtime, '/auth/login', { headers: {}, body: { email: 'one@example.test' } }), { next: true });
  await runtime.api.state.syncAccountTombstones();
});

test('arranque: las lápidas heredadas del archivo pasan al almacén y se cargan todas las durables', async () => {
  const recorded = [];
  const runtime = runtimeWith({
    async deletedAmong() { return []; },
    async record(userId, entry) { recorded.push([userId, entry.source, entry.receiptId]); },
    async listDeleted() { return ['legacy-u', 'other-process-u']; },
  }, { legacy: { 'legacy-u': { receipt_id: 'delete_fixture' } } });
  await runtime.api.state.syncAccountTombstones();
  assert.deepEqual(recorded, [['legacy-u', 'LEGACY_STATE_FILE', 'delete_fixture']]);
  assert.deepEqual([...runtime.api.state.deletedUserIds].sort(), ['legacy-u', 'other-process-u']);
});

test('autoridad postgres sin almacén ⇒ IDENTITY_WRITER_REQUIRED al sincronizar', async () => {
  const previous = process.env.BEATGALER_CONTROL_PLANE_AUTHORITY;
  process.env.BEATGALER_CONTROL_PLANE_AUTHORITY = 'postgres';
  try {
    await assert.rejects(runtimeWith(null).api.state.syncAccountTombstones(), { code: 'IDENTITY_WRITER_REQUIRED' });
  } finally {
    if (previous === undefined) delete process.env.BEATGALER_CONTROL_PLANE_AUTHORITY;
    else process.env.BEATGALER_CONTROL_PLANE_AUTHORITY = previous;
  }
});

test('recordAccountTombstone: COMMIT fallido rechaza y no marca la cuenta en el proceso', async () => {
  const runtime = runtimeWith({ async deletedAmong() { return []; }, async record() { throw new Error('commit failed'); }, async listDeleted() { return []; } });
  await assert.rejects(runtime.api.state.recordAccountTombstone('u1', { receiptId: 'delete_x', deletedAt: Date.now() }), /commit failed/);
  assert.equal(runtime.api.state.deletedUserIds.has('u1'), false);
});

test('almacén PG: BEGIN/INSERT/COMMIT; un COMMIT fallido hace ROLLBACK, rechaza y libera la conexión', async () => {
  for (const failAt of [null, 'COMMIT']) {
    const statements = [];
    let released = 0;
    const pool = {
      async query(sql, params) { statements.push([sql, params]); return { rows: [{ user_id: 'u9' }] }; },
      async connect() {
        return {
          async query(sql, params) {
            statements.push([sql.replace(/\s+/g, ' ').trim(), params]);
            if (sql === failAt) throw new Error('commit failed');
            return { rows: [], rowCount: 1 };
          },
          release() { released += 1; },
        };
      },
    };
    const store = createPostgresAccountTombstones(pool);
    const recording = store.record('u9', { receiptId: 'delete_x', deletedAt: 0 });
    if (failAt) await assert.rejects(recording, /commit failed/);
    else await recording;
    assert.deepEqual(statements.map(([sql]) => sql.split(' ')[0]), ['BEGIN', 'INSERT', 'COMMIT', ...(failAt ? ['ROLLBACK'] : [])]);
    assert.match(statements[1][0], /^INSERT INTO account_tombstones\(user_id,receipt_id,source,deleted_at\) VALUES\(\$1,\$2,\$3,\$4\) ON CONFLICT\(user_id\) DO NOTHING$/);
    assert.deepEqual(statements[1][1].slice(0, 3), ['u9', 'delete_x', 'ACCOUNT_DELETE']);
    assert.equal(released, 1);
    assert.deepEqual(await store.deletedAmong(['u9', 'u9', '']), ['u9']);
  }
});
