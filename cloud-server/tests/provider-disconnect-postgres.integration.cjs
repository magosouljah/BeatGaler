'use strict';

// X132 con bloqueos reales: la desconexión de X y el cierre de la sesión que la pide se ordenan entre sí.
// Usa la base efímera verificada por run-cloud-tests.mjs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { applyMigrations } = require('../postgres-migrations');
const { runnerDatabase } = require('./helpers/accounts-postgres.cjs');
const { createProviderIdentityAuthority } = require('../provider-identity-authority');


// Detiene la transacción de la desconexión justo antes de la sentencia indicada y entrega su PID.
function pausingPool(pool, before) {
  const gate = {};
  gate.reached = new Promise(resolve => { gate.arrive = resolve; });
  gate.open = new Promise(resolve => { gate.release = resolve; });
  return Object.assign(gate, {
    async connect() {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, property) {
          if (property === 'query') {
            return async (...args) => {
              if (before.test(String(args[0]).trim())) {
                gate.arrive((await target.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
                await gate.open;
              }
              return target.query(...args);
            };
          }
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  });
}

// Termina cuando PostgreSQL confirma que `blocked` espera a `blocker`; el límite solo evita una prueba colgada.
async function waitUntilBlocked(pool, blocked, blocker) {
  for (const limit = Date.now() + 10_000; Date.now() < limit;) {
    const { rows } = await pool.query('SELECT $2::int = ANY(pg_blocking_pids($1::int)) AS blocked', [blocked, blocker]);
    if (rows[0].blocked) return;
  }
  assert.fail(`el proceso ${blocked} no llegó a esperar a ${blocker}`);
}

async function main() {
  const { url } = runnerDatabase();
  const pool = new Pool({ connectionString: url, ssl: false, max: 6 });
  try {
    await applyMigrations(pool);

    const prepare = async id => {
      const sessionHash = crypto.createHash('sha256').update(`session-${id}`).digest('hex');
      await pool.query("INSERT INTO users(id,username,username_source) VALUES($1,$2,'x')", [`usr_${id}`, id]);
      await pool.query(`INSERT INTO provider_identities(id,user_id,provider,provider_subject,profile)
        VALUES($1,$2,'x',$3,'{}'::jsonb),($4,$2,'google',$5,'{}'::jsonb)`,
      [`prv_x_${id}`, `usr_${id}`, `x-${id}`, `prv_g_${id}`, `g-${id}`]);
      await pool.query("INSERT INTO auth_sessions(session_key_hash,user_id,created_at,expires_at) VALUES($1,$2,now(),now()+interval '1 hour')",
        [sessionHash, `usr_${id}`]);
      return { provider: 'x', userId: `usr_${id}`, sessionHash };
    };
    const state = async id => ({
      ...(await pool.query('SELECT username,username_source FROM users WHERE id=$1', [`usr_${id}`])).rows[0],
      providers: (await pool.query('SELECT provider FROM provider_identities WHERE user_id=$1 ORDER BY provider', [`usr_${id}`]))
        .rows.map(row => row.provider),
    });
    const authority = (source, bridgeCalls) => createProviderIdentityAuthority({
      pool: source, getBridge: () => ({ disconnectProviderByUserId(...args) { bridgeCalls.push(args); } }),
    });

    // Gana la desconexión: el cierre de la sesión espera a su COMMIT.
    {
      const input = await prepare('first');
      const calls = [];
      const paused = pausingPool(pool, /^COMMIT$/);
      const disconnecting = authority(paused, calls).prepareDisconnect(input);
      const disconnectPid = await paused.reached;
      const closer = await pool.connect();
      try {
        const closerPid = (await closer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const closing = closer.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [input.sessionHash]);
        await waitUntilBlocked(pool, closerPid, disconnectPid);
        paused.release();
        assert.equal((await disconnecting).connected, true);
        assert.equal((await closing).rowCount, 1);
      } finally {
        paused.release();
        closer.release();
      }
      const after = await state('first');
      assert.match(after.username, /^first#\d{4}$/);
      assert.deepEqual([after.username_source, after.providers], ['beatgaler', ['google']]);
      assert.deepEqual(calls, [['usr_first', 'x', after.username]]);
    }

    // Gana el cierre: la desconexión espera, no encuentra la sesión y no cambia nada.
    {
      const input = await prepare('second');
      const calls = [];
      const before = await state('second');
      const paused = pausingPool(pool, /^SELECT 1 FROM auth_sessions/);
      const closer = await pool.connect();
      try {
        const closerPid = (await closer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await closer.query('BEGIN');
        await closer.query('DELETE FROM auth_sessions WHERE session_key_hash=$1', [input.sessionHash]);
        const disconnecting = authority(paused, calls).prepareDisconnect(input);
        const refused = assert.rejects(disconnecting, { code: 'OAUTH_LINK_SESSION_INVALID' });
        const disconnectPid = await paused.reached;
        paused.release();
        await waitUntilBlocked(pool, disconnectPid, closerPid);
        await closer.query('COMMIT');
        await refused;
      } finally {
        paused.release();
        closer.release();
      }
      assert.deepEqual(await state('second'), before);
      assert.deepEqual(calls, []);
    }
    console.log('provider-disconnect-postgres: PASS');
  } finally {
    await pool?.end();
    // Sin FORCE: cerraría conexiones que aún terminan y emitiría un error sin manejar después del PASS.
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
