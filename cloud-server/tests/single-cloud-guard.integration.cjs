'use strict';

// El runner verifica el centinela y asigna una base efímera a este archivo.
const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

async function lockHolders(pool) {
  const { rows } = await pool.query(`
    SELECT pid, application_name
    FROM pg_locks JOIN pg_stat_activity USING (pid)
    WHERE locktype = 'advisory' AND granted AND datname = current_database()
      AND classid = x'42475343'::int AND objid = x'4c4f5544'::int AND objsubid = 1
  `);
  return rows;
}

async function boundedExit(child) {
  return Promise.race([
    child.closed,
    delay(12_000, null, { ref: false }).then(() => assert.fail(`El proceso no salió.\n${child.output()}`)),
  ]);
}

test('Cloud toma el lock dedicado, rechaza al segundo tras reintentar y permite relevo al salir', async () => {
  await withAccountsPostgres(async ({ pool, start, launch }) => {
    const first = await start('first');
    const response = await fetch(`http://127.0.0.1:${first.port}/readyz`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'ready');
    const [held, ...others] = await lockHolders(pool);

    const second = launch('second', { retryMs: 2500 });
    const attempts = new Set();
    const outcome = second.startedOrExited;
    const settled = outcome.then(() => true);
    while (attempts.size < 2 && !await Promise.race([settled, delay(25, false)])) {
      const { rows } = await pool.query(`
        SELECT query_start::text FROM pg_stat_activity
        WHERE datname = current_database()
          AND application_name = 'beatgaler-single-cloud-guard'
          AND pid <> $1 AND query LIKE 'SELECT pg_try_advisory_lock%'
      `, [held?.pid ?? 0]);
      for (const row of rows) attempts.add(row.query_start);
    }
    assert.deepEqual(await outcome, { code: 1, signal: null }, second.output());
    assert.match(second.output(), /STOP-ENV CLOUD_AUTHORITY_ALREADY_HELD/);
    assert.ok(attempts.size >= 2, 'El segundo Cloud debe volver a intentar el lock.');
    assert.equal(held?.application_name, 'beatgaler-single-cloud-guard');
    assert.deepEqual(others, []);
    assert.deepEqual(await lockHolders(pool), [held]);

    first.shutdown();
    assert.deepEqual(await boundedExit(first), { code: 0, signal: null }, first.output());
    assert.match(first.output(), /SIGTERM received; draining HTTP/);
    const next = await start('second');
    const [newHolder] = await lockHolders(pool);
    assert.ok(newHolder && newHolder.pid !== held.pid);
    assert.ok(next.port > 0);
  });
});

test('Cloud drena HTTP y sale al perder la conexión dedicada', async () => {
  await withAccountsPostgres(async ({ pool, start }) => {
    const cloud = await start('lost');
    const [held] = await lockHolders(pool);
    assert.ok(held, 'El Cloud debe tener un backend dedicado que se pueda terminar.');
    const { rows: [result] } = await pool.query('SELECT pg_terminate_backend($1) AS terminated', [held.pid]);
    assert.equal(result.terminated, true);
    assert.deepEqual(await boundedExit(cloud), { code: 1, signal: null }, cloud.output());
    assert.match(cloud.output(), /STOP-ENV CLOUD_AUTHORITY_LOCK_LOST/);
    assert.match(cloud.output(), /CLOUD_AUTHORITY_LOCK_LOST received; draining HTTP/);
  });
});

test('catalog-worker arranca con el Cloud activo y el lock sigue en el Cloud', async () => {
  await withAccountsPostgres(async ({ pool, start, launch }) => {
    await pool.query("INSERT INTO transport_bots(id) VALUES ('Bot20')");
    await pool.query(`INSERT INTO catalog_native_activation
      (environment_id, run_id, transport_bot_ids, direct_token_exposure, manifest_sha256, instance_inventory)
      VALUES ('single-cloud-guard', 'test', '["Bot20"]', 'FRESH_BOTS', repeat('a', 64), '[]')`);
    await start('cloud');
    const holders = await lockHolders(pool);
    const worker = launch('worker', { catalogWorker: true });
    assert.deepEqual(await worker.startedOrExited, { started: true }, worker.output());
    assert.equal(holders.length, 1);
    assert.deepEqual(await lockHolders(pool), holders);
  });
});
