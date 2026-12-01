'use strict';

// E3c con PostgreSQL efímero: el cerrojo por correo del alta. Comprueba lo que un doble no puede demostrar: cuándo libera
// PG el cerrojo, qué responde de verdad al desbloqueo y a ROLLBACK, y si la conexión descartada se cierra.
const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Client, Pool } = require('pg');
const { createPendingSignupService } = require('../pending-signup-service');
const { runnerDatabase, withAccountsPostgres } = require('./helpers/accounts-postgres.cjs');

const signup = { signup_id: 'psu_lock', continuation_secret: 'sc_lock', status: 'DELIVERY_PENDING' };
const created = { accepted: true, created: true, ...signup };

async function until(check, message) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

function withServices(exercise) {
  const { url } = runnerDatabase();
  return withAccountsPostgres(async ({ pool: observer }) => {
    const pools = [];
    // Un servicio con un solo cliente. Sin cierre por inactividad, su conexión solo termina si se descarta.
    function service() {
      const pool = new Pool({ connectionString: url, ssl: false, max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 5000 });
      pools.push(pool);
      // `pids`: la conexión de cada préstamo. `query` puede sustituir una sentencia o no enviarla; `create` es el alta.
      const lab = { pids: [], query: (_sql, send) => send(), create: async () => signup };
      const connect = pool.connect.bind(pool);
      pool.connect = async () => {
        const client = await connect();
        lab.pids.push(client.processID);
        const send = (...args) => Client.prototype.query.apply(client, args);
        client.query = async (...args) => lab.query(args[0], () => send(...args), send);
        return client;
      };
      const { begin } = createPendingSignupService({
        pool, runtime: { create: () => lab.create() }, env: { BEATGALER_SIGNUP_PEPPER: 'p'.repeat(32) },
      });
      return Object.assign(lab, { begin: email => begin({ email }) });
    }
    // Quién tiene (`granted`) o espera el cerrojo de ese correo.
    const locks = async email => (await observer.query(`SELECT l.pid, l.granted
      FROM pg_locks AS l, (SELECT hashtextextended($1, 0) AS key) AS k
      WHERE l.locktype = 'advisory' AND l.objsubid = 1
        AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)
      ORDER BY l.granted DESC`, [`pending-signup:${email}`])).rows;
    const backend = async pid => (await observer.query('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0] ?? null;
    const closed = (pid, name) => until(async () => await backend(pid) === null, `${name}: el cliente volvió al pool`);
    try {
      await exercise({ observer, service, locks, backend, closed });
    } finally {
      await Promise.all(pools.map(pool => pool.end()));
    }
  });
}

test('si el alta termina o falla, PG confirma el desbloqueo y el ROLLBACK, y se reutiliza la conexión sin cerrojo', async () => {
  await withServices(async ({ service, locks, backend }) => {
    const email = 'reused@signup.example.test';
    const lab = service();
    const held = [];
    lab.create = async () => { held.push(...await locks(email)); return signup; };
    assert.deepEqual(await lab.begin(email), created);
    // Sin transacción abierta, PG también responde ROLLBACK.
    const original = new Error('fixture: work failed');
    lab.create = async () => { throw original; };
    await assert.rejects(lab.begin(email), error => error === original);
    // Un error real aborta una transacción abierta. Su ROLLBACK la termina.
    lab.query = async (sql, next, send) => {
      if (!sql.includes('FROM users')) return next();
      await send('BEGIN');
      return send('SELECT 1/0');
    };
    await assert.rejects(lab.begin(email), { code: '22012' });
    const [pid] = lab.pids;
    assert.deepEqual(lab.pids, [pid, pid, pid], 'cada alta reutiliza la misma conexión');
    assert.deepEqual(held, [{ pid, granted: true }]);
    assert.deepEqual(await locks(email), [], 'la conexión del pool no conserva el cerrojo');
    assert.deepEqual(await backend(pid), { state: 'idle' }, 'la conexión del pool no tiene una transacción abierta');
  });
});

test('si PG corta la espera del cerrojo, no hay alta, quien lo tiene lo conserva y se cierra la conexión que esperaba', async () => {
  await withServices(async ({ observer, service, locks, closed }) => {
    const email = 'cancelled@signup.example.test';
    const holder = service();
    const waiter = service();
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    holder.create = () => { entered.resolve(); return finish.promise; };
    let calls = 0;
    waiter.create = async () => { calls += 1; return signup; };
    const first = holder.begin(email);
    first.catch(entered.reject);
    try {
      await entered.promise;
      const second = assert.rejects(waiter.begin(email), { code: '57014' });
      second.catch(() => {}); // Se comprueba abajo.
      const waiting = await until(async () => (await locks(email)).find(lock => !lock.granted), 'el segundo no esperó el cerrojo');
      assert.deepEqual([waiting.pid], waiter.pids);
      // El mismo error que `statement_timeout`: falla la consulta y la conexión sigue viva.
      await observer.query('SELECT pg_cancel_backend($1)', [waiting.pid]);
      await second;
      await closed(waiting.pid, 'espera cortada');
      assert.equal(calls, 0);
      assert.deepEqual(await locks(email), [{ pid: holder.pids[0], granted: true }], 'el primero conserva su cerrojo');
    } finally {
      finish.resolve(signup);
    }
    assert.deepEqual(await first, created);
    assert.deepEqual(await locks(email), []);
    assert.deepEqual(await waiter.begin(email), created);
    assert.equal(calls, 1);
  });
});

test('sin acuse del cerrojo, desbloqueo o ROLLBACK confirmados, la conexión se cierra y otro proceso puede tomar el cerrojo', async () => {
  await withServices(async ({ service, locks, closed }) => {
    const original = new Error('fixture: work failed');
    const notSent = () => { throw new Error('fixture: statement not sent'); };
    for (const { name, query, create, error } of [
      // PG tomó el cerrojo, pero su respuesta no llega.
      { name: 'acuse perdido', error: { message: 'fixture: lost acknowledgement' }, query: async (sql, next) => {
        const result = await next();
        if (sql.includes('pg_advisory_lock')) throw new Error('fixture: lost acknowledgement');
        return result;
      } },
      { name: 'desbloqueo no enviado', query: (sql, next) => (sql.includes('pg_advisory_unlock') ? notSent() : next()) },
      { name: 'desbloqueo no enviado tras un fallo', create: async () => { throw original; }, error: { message: original.message },
        query: (sql, next) => (sql.includes('pg_advisory_unlock') ? notSent() : next()) },
      // Si el cerrojo ya no era de esta conexión, PG responde `false` de verdad.
      { name: 'desbloqueo false', query: async (sql, next, send) => {
        if (sql.includes('pg_advisory_unlock(')) await send('SELECT pg_advisory_unlock_all()');
        return next();
      } },
      // La transacción sigue abierta, sin abortar: en ella PG sí confirmaría el desbloqueo.
      { name: 'transacción abierta', create: async () => { throw original; }, error: { message: original.message },
        query: async (sql, next, send) => {
          if (sql === 'ROLLBACK') return notSent();
          if (sql.includes('FROM users')) await send('BEGIN');
          return next();
        } },
    ]) {
      const email = `${name.replaceAll(' ', '-').normalize('NFD').replace(/[^a-z-]/g, '')}@signup.example.test`;
      const lab = service();
      if (query) lab.query = query;
      if (create) lab.create = create;
      if (error) await assert.rejects(lab.begin(email), error, name);
      else assert.deepEqual(await lab.begin(email), created, name);
      await closed(lab.pids[0], name);
      assert.deepEqual(await locks(email), [], name);
      assert.deepEqual(await service().begin(email), created, name);
    }
  });
});
