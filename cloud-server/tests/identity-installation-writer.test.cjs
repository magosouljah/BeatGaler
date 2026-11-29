'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { createPostgresInstallationWriter } = require('../identity-installation-writer');
const { COMPAT_STATE_KEY, PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');

const previous = { linkedAccounts: { removed: { beatgalerAccountId: 'other-account' } } };
const ownEntry = { beatgalerAccountId: 'own-account' };
const snapshot = { linkedAccounts: { ...previous.linkedAccounts, own: ownEntry } };

function createContendedWriter(conflicts) {
  let durable = structuredClone(previous);
  let reads = 0;
  const clients = [];
  const pool = {
    async connect() {
      let pending;
      const usage = { transactions: [], updates: 0, releases: 0 };
      clients.push(usage);
      return {
        async query(sql, params) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            usage.transactions.push(sql);
            if (sql === 'COMMIT') {
              assert.ok(pending);
              durable = pending;
            }
            if (sql === 'ROLLBACK') pending = undefined;
            return {};
          }
          assert.equal(params[0], COMPAT_STATE_KEY);
          if (sql.startsWith('SELECT payload FROM runtime_compat_state')) {
            const payload = structuredClone(durable);
            // El SELECT ya tomó su copia. La escritura ajena queda confirmada antes del UPDATE.
            reads += 1;
            if (reads <= conflicts) {
              delete durable.linkedAccounts.removed;
              durable.linkedAccounts.foreign = { beatgalerAccountId: `other-${reads}` };
            }
            return { rows: [{ payload }] };
          }
          assert.match(sql, /^UPDATE runtime_compat_state\b/);
          usage.updates += 1;
          // El doble evalúa el predicado que recibe. Sin él, acepta y confirma la copia obsoleta.
          if (/\bAND\s+payload\s*=\s*\$3::jsonb\b/i.test(sql) &&
              !isDeepStrictEqual(durable, JSON.parse(params[2]))) {
            return { rowCount: 0 };
          }
          pending = JSON.parse(params[1]);
          return { rowCount: 1 };
        },
        release() { usage.releases += 1; },
      };
    },
  };
  const runtime = new PostgresControlPlaneRuntime({ pool });
  return {
    write: createPostgresInstallationWriter(runtime),
    flush: () => runtime.flush(),
    clients,
    readDurable: () => durable,
    readCount: () => reads,
  };
}

test('reintenta sobre la escritura ajena sin perder entradas ni resucitar la borrada', async () => {
  const writer = createContendedWriter(1);
  await writer.write(previous, snapshot);
  await writer.flush();

  assert.deepEqual(writer.readDurable(), {
    linkedAccounts: { foreign: { beatgalerAccountId: 'other-1' }, own: ownEntry },
  }, 'el COMMIT debe conservar ambas entradas y respetar el borrado ajeno');
  assert.equal(writer.readCount(), 2);
  assert.deepEqual(writer.clients, [{ transactions: ['BEGIN', 'COMMIT'], updates: 2, releases: 1 }]);
});

test('cinco conflictos provocan ROLLBACK y el fallo de durabilidad X80 sin rechazos sin manejar', async () => {
  const writer = createContendedWriter(5);
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const operation = writer.write(previous, snapshot);
    // Deja que el rechazo pueda hacerse visible antes de que el llamador adjunte su manejador.
    await setImmediate();
    let durabilityError;
    await assert.rejects(operation, error => {
      assert.equal(error.message, 'PostgreSQL control-plane durability failed during runtime compatibility state: Runtime compatibility state kept changing during installation persistence.');
      durabilityError = error;
      return true;
    });
    await assert.rejects(writer.flush(), error => error === durabilityError);
    await assert.rejects(writer.write(previous, snapshot), error => error === durabilityError);
    assert.equal(writer.readCount(), 5);
    assert.deepEqual(writer.clients, [{ transactions: ['BEGIN', 'ROLLBACK'], updates: 5, releases: 1 }]);
    assert.deepEqual(writer.readDurable(), { linkedAccounts: { foreign: { beatgalerAccountId: 'other-5' } } });
    assert.deepEqual(unhandled, []);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});
