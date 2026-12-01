'use strict';

// E6 debe retirar estas caracterizaciones y sustituirlas por pruebas de aislamiento y durabilidad.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { createGuardContext, mountAccountRouteGuards, ROUTE_GUARD_TABLE } = require('../account-route-guards');
const { installExpressDurabilityBarrier } = require('../control-plane-json-compat');
const { createPostgresSessionWriter } = require('../identity-store');
const { installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');
const { installRuntimeOperability } = require('../runtime-operability');

const sessionA = createHash('sha256').update('invented-session-A').digest('hex');
const initialPasswords = { a: 'old-a', b: 'old-b' };
const failedCommit = new Error('fixture: A COMMIT failed before reaching PostgreSQL');

function snapshot(passwordA, passwordB, keepSessionA = false) {
  const user = (id, passwordHash) => ({
    id, username: id, email: `${id}@example.test`, passwordHash, passwordSalt: 'fixture', createdAt: 1,
  });
  return {
    users: [user('a', passwordA), user('b', passwordB)],
    sessions: keepSessionA ? { [sessionA]: { userId: 'a', createdAt: 1, expiresAt: 4_102_444_800_000 } } : {},
  };
}

function transactionDouble() {
  let committed = { passwords: initialPasswords, sessions: [sessionA] };
  const transactions = [];
  const enteredCommit = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const pool = {
    async connect() {
      const statements = [];
      const pending = structuredClone(committed);
      const first = transactions.length === 0;
      transactions.push(statements);
      return {
        async query(sql, params = []) {
          statements.push([sql, params]);
          if (sql === 'BEGIN' || sql === 'ROLLBACK') return { command: sql };
          if (sql === 'COMMIT') {
            if (first) {
              enteredCommit.resolve();
              await releaseCommit.promise;
              throw failedCommit;
            }
            committed = pending;
            return { command: sql };
          }
          if (/^UPDATE users SET password_hash=\$2,updated_at=now\(\) WHERE id=\$1$/.test(sql)) {
            assert.ok(Object.hasOwn(pending.passwords, params[0]));
            pending.passwords[params[0]] = params[1];
            return { rowCount: 1 };
          }
          if (sql === 'DELETE FROM auth_sessions WHERE session_key_hash=ANY($1::text[])') {
            pending.sessions = pending.sessions.filter(hash => !params[0].includes(hash));
            return { rowCount: 1 };
          }
          assert.fail(`Unexpected SQL: ${sql}`);
        },
        release() {},
      };
    },
  };
  return {
    pool, transactions, committed: () => committed,
    enteredCommit: enteredCommit.promise, failCommit: releaseCommit.resolve,
  };
}

async function fixture() {
  const db = transactionDouble();
  const initialAuth = snapshot(initialPasswords.a, initialPasswords.b, true);
  const runtime = new PostgresControlPlaneRuntime({
    pool: db.pool, cryptoConfig: { key: Buffer.alloc(32, 1), keyVersion: 1 },
  });
  await installMultiprocessAuthSnapshotCompatibility(runtime, db.pool, { initialAuth });
  return { db, runtime, save: createPostgresSessionWriter(runtime, initialAuth) };
}

function healthHandler() {
  const routes = new Map();
  const app = { use() {}, get(path, handler) { routes.set(path, handler); }, set() {} };
  const ctx = createGuardContext();
  installRuntimeOperability(ctx, { env: { NODE_ENV: 'test', BEATGALER_DEPLOYMENT_ENV: 'test' } });
  mountAccountRouteGuards(app, ROUTE_GUARD_TABLE, ctx);
  app.use(() => {});
  return routes.get('/healthz');
}

test('X80: /healthz waits for another user’s COMMIT and sends 503 when it fails', { timeout: 5000 }, async () => {
  const { db, runtime, save } = await fixture();
  const errors = [];
  const sent = [];
  const express = {
    response: {
      status(code) { this.statusCode = code; return this; },
      json(body) { return this.send(JSON.stringify(body)); },
      send(body) { sent.push({ code: this.statusCode, body: JSON.parse(body) }); this.writableEnded = true; return this; },
      removeHeader() {},
      setHeader() {},
    },
  };
  const restore = installExpressDurabilityBarrier(express, runtime, { logger: { error(...args) { errors.push(args); } } });
  const health = healthHandler();
  const saving = assert.rejects(save(snapshot('new-a', initialPasswords.b, true)), { cause: failedCommit });
  try {
    await Promise.race([db.enteredCommit, saving.then(() => assert.fail('Save failed before COMMIT'))]);
    health({}, Object.create(express.response));
    await nextTurn();
    assert.deepEqual(sent, [], '/healthz must still be waiting while A is at COMMIT');
    db.failCommit();
    await saving;
    await nextTurn();
    assert.deepEqual(sent, [{ code: 503, body: { error: 'Control-plane persistence unavailable. Request was not acknowledged.' } }]);
    assert.equal(errors.length, 1);
    assert.equal(db.transactions.length, 1, '/healthz must not open a transaction');
  } finally {
    db.failCommit();
    restore();
    await saving;
  }
});

test('X80: after A’s password change and logout fail at COMMIT, poison rejects B and bypassing it loses A’s delta', async () => {
  const { db, runtime, save } = await fixture();
  assert.deepEqual(db.committed(), { passwords: initialPasswords, sessions: [sessionA] });
  db.failCommit();
  let poison;
  await assert.rejects(save(snapshot('new-a', initialPasswords.b)), error => {
    assert.equal(error.cause, failedCommit);
    poison = error;
    return true;
  });
  const updatePassword = 'UPDATE users SET password_hash=$2,updated_at=now() WHERE id=$1';
  assert.deepEqual(db.transactions, [[
    ['BEGIN', []], [updatePassword, ['a', 'new-a']],
    ['DELETE FROM auth_sessions WHERE session_key_hash=ANY($1::text[])', [[sessionA]]],
    ['COMMIT', []], ['ROLLBACK', []],
  ]]);
  await assert.rejects(save(snapshot('new-a', 'blocked-b')), error => error === poison);
  assert.equal(db.transactions.length, 1, 'B was rejected before acquiring a client');
  assert.deepEqual(db.committed(), { passwords: initialPasswords, sessions: [sessionA] });

  // Retirar únicamente el veneno y la cola rechazada, conservando las bases de los deltas.
  runtime.poisoned = null;
  runtime.tail = Promise.resolve();
  await save(snapshot('new-a', 'committed-b'));
  await runtime.flush();
  assert.equal(db.transactions.length, 2);
  assert.deepEqual(db.transactions[1], [['BEGIN', []], [updatePassword, ['b', 'committed-b']], ['COMMIT', []]]);
  assert.deepEqual(db.committed(), { passwords: { a: 'old-a', b: 'committed-b' }, sessions: [sessionA] });
});
