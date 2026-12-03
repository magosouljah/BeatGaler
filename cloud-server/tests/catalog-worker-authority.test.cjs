'use strict';

// E5 · P10 (§10.3): the catalog worker starts after the Cloud, on the exact schema, without migrating or reading accounts.
const assert = require('node:assert/strict');
const test = require('node:test');
const { main, requireWorkerAuthority } = require('../catalog-worker');

const EPOCH = 'd'.repeat(32);
const pool = { query: async () => ({ rows: [] }) };

test('esquema exacto y un Cloud vivo con época: el worker puede seguir', async () => {
  const calls = [];
  const epoch = await requireWorkerAuthority(pool, {
    exactSchema: async got => { calls.push('schema'); assert.equal(got, pool); },
    liveEpoch: async query => { calls.push('epoch'); assert.equal(typeof query, 'function'); return EPOCH; },
  });
  assert.equal(epoch, EPOCH);
  assert.deepEqual(calls, ['schema', 'epoch']);
});

test('sin Cloud vivo (ningún titular del cerrojo con época) el worker no arranca', async () => {
  await assert.rejects(requireWorkerAuthority(pool, { exactSchema: async () => {}, liveEpoch: async () => null }),
    /STOP-ENV CATALOG_WORKER_CLOUD_REQUIRED/);
});

test('un esquema distinto del binario detiene el worker antes de mirar el Cloud, y nunca migra', async () => {
  let asked = false;
  await assert.rejects(requireWorkerAuthority(pool, {
    exactSchema: async () => { throw Object.assign(new Error('missing'), { code: 'ACCOUNT_SCHEMA_INCOMPLETE' }); },
    liveEpoch: async () => { asked = true; return EPOCH; },
  }), { code: 'ACCOUNT_SCHEMA_INCOMPLETE' });
  assert.equal(asked, false);
});

test('con autoridad json o sin PostgreSQL el worker se niega antes de abrir conexiones', async t => {
  const saved = process.env;
  t.after(() => { process.env = saved; });
  for (const env of [
    { BEATGALER_CATALOG_WORKER_ENABLED: 'true', BEATGALER_CONTROL_PLANE_AUTHORITY: 'json' },
    { BEATGALER_CATALOG_WORKER_ENABLED: 'true', BEATGALER_CONTROL_PLANE_AUTHORITY: 'postgres', BEATGALER_POSTGRES_ENABLED: 'false' },
  ]) {
    process.env = { ...env };
    await assert.rejects(main(), /STOP-ENV ACCOUNT_AUTHORITY_(JSON_RETIRED|POSTGRES_REQUIRED)/);
  }
});
