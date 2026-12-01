'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { withExternalWaitLock } = require('../postgres-external-wait');

const HASH = 'hashtext($1)';

function fakePool({ max = 3, statementTimeout = 5000 } = {}) {
  const waiting = [];
  const state = { borrowed: 0, peak: 0, connects: 0 };
  function lend(resolve) {
    state.borrowed++;
    state.connects++;
    state.peak = Math.max(state.peak, state.borrowed);
    resolve({
      async query(sql) { return { rows: sql.includes('unlock') ? [{ pg_advisory_unlock: true }] : [] }; },
      release() {
        state.borrowed--;
        if (waiting.length) lend(waiting.shift());
      },
    });
  }
  return {
    state,
    options: { statement_timeout: statementTimeout },
    connect: () => new Promise(resolve => (state.borrowed < max ? lend(resolve) : waiting.push(resolve))),
  };
}

async function settle() {
  for (let i = 0; i < 20; i++) await nextTurn();
}

test('una misma clave ocupa un solo cliente y no frena a las demás', async () => {
  const pool = fakePool();
  const gate = Promise.withResolvers();
  const order = [];
  const repeated = Array.from({ length: 10 }, (_, i) => withExternalWaitLock(pool, HASH, 'usuario-a', async () => {
    if (i === 0) await gate.promise;
    order.push(i);
  }));
  await settle();
  assert.equal(pool.state.borrowed, 1, 'las repeticiones deben esperar sin cliente');

  assert.equal(await withExternalWaitLock(pool, HASH, 'usuario-b', async () => 'ok'), 'ok');
  assert.deepEqual(order, [], 'el usuario B termina mientras A sigue esperando al proveedor');

  gate.resolve();
  await Promise.all(repeated);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(pool.state.borrowed, 0);
  assert.equal(pool.state.peak, 2);
});

test('un fallo del primero deja pasar al siguiente de la misma clave', async () => {
  const pool = fakePool();
  const failure = new Error('fallo del proveedor');
  const first = withExternalWaitLock(pool, HASH, 'a', async () => { throw failure; });
  const second = withExternalWaitLock(pool, HASH, 'a', async () => 'segundo');
  await assert.rejects(first, error => error === failure);
  assert.equal(await second, 'segundo');
  assert.equal(pool.state.borrowed, 0);
});

test('la espera tiene plazo, no ejecuta la acción y quien llega después no adelanta al titular', async () => {
  const pool = fakePool({ statementTimeout: 30 });
  const gate = Promise.withResolvers();
  const events = [];
  const holder = withExternalWaitLock(pool, HASH, 'a', async () => { await gate.promise; events.push('titular'); });
  await settle();
  await assert.rejects(
    withExternalWaitLock(pool, HASH, 'a', async () => { events.push('vencido'); }),
    { code: 'EXTERNAL_WAIT_QUEUE_TIMEOUT' },
  );
  const late = withExternalWaitLock(pool, HASH, 'a', async () => { events.push('tardio'); });
  await settle();
  assert.equal(pool.state.connects, 1, 'el plazo vencido no abre paso a otro cliente mientras el titular sigue');
  gate.resolve();
  await Promise.all([holder, late]);
  assert.deepEqual(events, ['titular', 'tardio']);
});
