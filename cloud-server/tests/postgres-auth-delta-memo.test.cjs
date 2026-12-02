'use strict';
// M7.4c: el flush incremental de identidad (installMultiprocessAuthSnapshotCompatibility) debe emitir EXACTAMENTE las mismas
// sentencias y parámetros que el algoritmo de referencia sin memo (clone de la base deseada + buildLegacyRows previo/actual en
// cada flush). Secuencias: alta, cambio de email, nueva sesión, revocación, borrado, flush fallido + reintento (runtime que
// envenena y runtime que no). Los vaults no pasan por el delta desde E4c: un guardado que los lleve se rechaza.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { clone, mergeAuthSnapshotDelta, installMultiprocessAuthSnapshotCompatibility } = require('../postgres-auth-multiprocess-compat');
const { PostgresControlPlaneRuntime } = require('../postgres-control-plane-runtime');

const CRYPTO = { key: Buffer.alloc(32, 7), keyVersion: 1 };
const FAR = 9_999_999_999_999;
const sha = value => crypto.createHash('sha256').update(String(value)).digest('hex');

function normalize(value) {
  if (Buffer.isBuffer(value)) return `<buffer:${value.length}>`; // nonces aleatorios: solo la forma
  if (value instanceof Date) return `<date:${value.toISOString()}>`;
  if (Array.isArray(value)) return value.map(normalize);
  return value;
}

// Pool falso determinista. `script` puede inyectar un fallo en una sentencia (una vez).
function fakePool(script) {
  const log = [];
  const fired = new Set();
  const client = {
    async query(sql, params) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      log.push({ sql: text, params: normalize(params || []) });
      for (const rule of script.rules || []) {
        if (rule.match.test(text) && !fired.has(rule)) {
          fired.add(rule);
          throw rule.throw();
        }
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  return { log, async connect() { log.push({ sql: '<connect>' }); return client; } };
}

// Runtime que no se envenena (cola serie): un fallo deja seguir la cola, el caso en que un memo obsoleto sí importaría.
function lenientRuntime() {
  let tail = Promise.resolve();
  return {
    cryptoConfig: CRYPTO,
    enqueue(label, work) { const op = tail.then(work); tail = op.catch(() => {}); return op; },
    async flush() { await tail; },
  };
}

function realRuntime(pool) { return new PostgresControlPlaneRuntime({ pool, expectedSnapshotSha256: 'x', cryptoConfig: CRYPTO }); }

// Referencia: el instalador de la base 0833a59 (sin memo ni vaults), reescrito aquí sobre las funciones exportadas.
function referenceInstall(runtime, pool, initialAuth) {
  let desired = clone(initialAuth);
  runtime.saveAuthSnapshot = function saveAuthSnapshotDelta(snapshot) {
    const captured = clone(snapshot);
    const previous = clone(desired);
    desired = captured;
    return runtime.enqueue('auth snapshot delta', () => mergeAuthSnapshotDelta(pool, captured, runtime.cryptoConfig, previous));
  };
  return runtime;
}

function baseAuth() {
  return {
    users: [
      { id: 'u1', username: 'alpha#0001', usernameSource: 'beatgaler', email: 'a@example.test', passwordHash: 'h1', passwordSalt: 's1', createdAt: 10 },
      { id: 'u2', username: 'beta#0001', email: 'b@example.test', createdAt: 20, providers: { google: { id: 'g-2', email: 'b@example.test' } } },
      { id: 'u3', username: 'gamma#0001', email: 'c@example.test', passwordHash: 'h3', passwordSalt: 's3', createdAt: 30, mfaSecret: 'JBSWY3DPEHPK3PXP', providers: { x: { id: 'x-3' } } },
    ],
    sessions: {
      [sha('t1')]: { userId: 'u1', createdAt: 11, expiresAt: FAR },
      [sha('t3')]: { userId: 'u3', createdAt: 31, expiresAt: FAR },
    },
  };
}

// Cada paso muta el estado de trabajo (como server-core) y entrega el snapshot completo al runtime (como el rename virtual).
const STEPS = {
  alta(s) { s.users.push({ id: 'u4', username: 'delta#0001', email: 'd@example.test', passwordHash: 'h4', passwordSalt: 's4', createdAt: 40 }); s.sessions[sha('t4')] = { userId: 'u4', createdAt: 41, expiresAt: FAR }; },
  email(s) { s.users.find(u => u.id === 'u1').email = 'a2@example.test'; },
  sesion(s) { s.sessions[sha('t2')] = { userId: 'u2', createdAt: 21, expiresAt: FAR }; },
  revocacion(s) { delete s.sessions[sha('t1')]; },
  borrado(s) { s.users = s.users.filter(u => u.id !== 'u3'); delete s.sessions[sha('t3')]; },
  sesion2(s) { s.sessions[sha('t5')] = { userId: 'u1', createdAt: 51, expiresAt: FAR }; },
  retirarMfa(s) { delete s.users.find(u => u.id === 'u3').mfaSecret; },
  nombreU2(s) { s.users.find(u => u.id === 'u2').username = 'beta#0002'; },
};

// awaitEach=false encola todos los pasos antes del primer flush (rename seguidos sin respuesta intermedia); un número N espera
// solo los N primeros y encola el resto.
async function run({ install, makeRuntime, steps, script, awaitEach = true }) {
  const pool = fakePool(typeof script === 'function' ? script() : script);
  const runtime = makeRuntime(pool);
  const initial = baseAuth();
  await install(runtime, pool, initial);
  const state = clone(initial);
  const outcomes = [];
  const pending = [];
  for (const step of steps) {
    STEPS[step](state);
    let op;
    try { op = Promise.resolve(runtime.saveAuthSnapshot(clone(state))); } catch (error) { op = Promise.reject(error); }
    const settled = op.then(result => ({ step, ok: true, result }), e => ({ step, ok: false, error: String(e?.message || e) }));
    const wait = typeof awaitEach === 'number' ? outcomes.length < awaitEach : awaitEach;
    if (wait) outcomes.push(await settled); else pending.push(settled);
  }
  outcomes.push(...await Promise.all(pending));
  await Promise.resolve(runtime.flush()).catch(() => {});
  return { log: pool.log, outcomes };
}

const productionInstall = (runtime, pool, initialAuth) => installMultiprocessAuthSnapshotCompatibility(runtime, pool, { initialAuth });
const referenceInstallAsync = async (runtime, pool, initialAuth) => referenceInstall(runtime, pool, initialAuth);

async function same(name, config) {
  const got = await run({ ...config, install: productionInstall });
  const want = await run({ ...config, install: referenceInstallAsync });
  assert.deepEqual(got.outcomes, want.outcomes, `${name}: resultados por paso`);
  assert.deepEqual(got.log, want.log, `${name}: sentencias y parámetros emitidos`);
  return got;
}

const mfaDeleteFails = () => ({ rules: [{ match: /^DELETE FROM mfa_factors/, throw: () => new Error('injected mfa_factors failure') }] });

(async () => {
  const lifecycle = ['alta', 'email', 'sesion', 'revocacion', 'borrado', 'sesion2'];
  for (const makeRuntime of [realRuntime, () => lenientRuntime()]) {
    const r = await same(`ciclo de vida (${makeRuntime === realRuntime ? 'real' : 'sin veneno'})`, { makeRuntime, steps: lifecycle, script: {} });
    // Comportamiento esperado concreto (no solo igualdad con la referencia).
    const sqls = r.log.map(entry => entry.sql);
    assert.ok(sqls.some(s => /^INSERT INTO users/.test(s)), 'alta inserta el usuario');
    assert.ok(r.log.some(e => /^UPDATE users SET email=\$2/.test(e.sql) && e.params[1] === 'a2@example.test'), 'cambio de email');
    assert.ok(sqls.every(s => !/\bauth_sessions\b/i.test(s)), 'el delta no escribe altas ni revocaciones de sesión');
    assert.ok(r.log.some(e => /^DELETE FROM mfa_factors/.test(e.sql)), 'borrado de MFA');
    assert.ok(sqls.every(s => !/\bprovider_identities\b/i.test(s)), 'el delta no borra identidades de proveedor');
    assert.equal(r.log.filter(e => /^INSERT INTO users/.test(e.sql)).length, 1, 'un usuario sin cambios no se reemite');
  }
  // Renames seguidos antes del primer flush (la cola se llena sin respuesta intermedia).
  await same('ciclo de vida encolado', { makeRuntime: realRuntime, steps: lifecycle, script: {}, awaitEach: false });

  // Flush fallido seguido de reintento: con el runtime real queda envenenado; con uno que no envenena el delta siguiente se
  // calcula sobre la base deseada (comportamiento heredado), no sobre el último flush confirmado.
  const failReal = await same('fallo + reintento (real)', { makeRuntime: realRuntime, steps: ['email', 'retirarMfa', 'sesion2', 'nombreU2'], script: mfaDeleteFails });
  assert.deepEqual(failReal.outcomes.map(o => o.ok), [true, false, false, false]);
  const failLenient = await same('fallo + reintento (sin veneno)', { makeRuntime: () => lenientRuntime(), steps: ['email', 'retirarMfa', 'sesion2', 'nombreU2', 'revocacion'], script: mfaDeleteFails });
  assert.deepEqual(failLenient.outcomes.map(o => o.ok), [true, false, true, true, true]);
  assert.equal(failLenient.log.filter(e => /^DELETE FROM mfa_factors/.test(e.sql)).length, 1,
    'el borrado del flush fallido no se reemite (heredado)');
  await same('fallo + reintento encolado (sin veneno)', { makeRuntime: () => lenientRuntime(), steps: ['email', 'retirarMfa', 'sesion2', 'nombreU2'], script: mfaDeleteFails, awaitEach: false });

  // Fallo al construir filas (sal ausente) en el flush N: N+1 calcula su delta sobre N y falla igual.
  STEPS.salRota = s => { delete s.users.find(u => u.id === 'u1').passwordSalt; };
  STEPS.salOk = s => { s.users.find(u => u.id === 'u1').passwordSalt = 's1'; };
  await same('fallo de filas + reintento (sin veneno)', { makeRuntime: () => lenientRuntime(), steps: ['email', 'salRota', 'sesion', 'salOk', 'sesion2'], script: {} });

  // E4c: si un vault llega al guardado, falla antes de cambiar la base. El siguiente guardado emite lo mismo que si ese
  // intento no hubiera existido, y la cola no se envenena. Antes o después de un flush confirmado (con memo).
  STEPS.emailU2 = s => { s.users.find(u => u.id === 'u2').email = 'b2@example.test'; };
  for (const previous of [[], ['email']]) {
    const runs = [];
    for (const blocked of [true, false]) {
      const pool = fakePool({});
      const runtime = realRuntime(pool);
      const state = baseAuth();
      await productionInstall(runtime, pool, clone(state));
      for (const step of previous) { STEPS[step](state); await runtime.saveAuthSnapshot(clone(state)); }
      STEPS.emailU2(state);
      for (const field of blocked ? ['storageChatId', 'storageChatTitle', 'storageCreatedAt'] : []) {
        const forged = clone(state);
        forged.users[1][field] = '-2002';
        let providerWrites = 0;
        const statements = pool.log.length;
        assert.throws(() => runtime.saveAuthSnapshot(forged, async () => { providerWrites += 1; }),
          { code: 'LEGACY_VAULT_WRITE_BLOCKED' }, 'el delta rechaza el vault antes de encolar');
        await runtime.flush();
        assert.deepEqual([pool.log.length, providerWrites], [statements, 0], 'no llega a SQL');
      }
      await runtime.saveAuthSnapshot(clone(state));
      runs.push(pool.log);
    }
    assert.deepEqual(runs[0], runs[1], 'el intento rechazado conserva la base del delta');
    assert.ok(runs[0].some(e => /^UPDATE users SET email=\$2/.test(e.sql) && e.params[1] === 'b2@example.test'));
    assert.ok(runs[0].every(e => !/vaults|quarantine/.test(e.sql)));
  }
  console.log('postgres-auth-delta-memo tests: PASS');
})().catch(error => { console.error(error); process.exitCode = 1; });
