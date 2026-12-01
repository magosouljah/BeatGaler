'use strict';

// E3b: la activación reserva la instalación antes de crear la cuenta, la renueva justo antes de Telegram y conserva su
// cerrojo hasta después de liberarla. Los bloqueos y las caídas reales se prueban con PostgreSQL.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { createSessionAuthority } = require('../session-authority');
const { createPendingSignupRuntime } = require('../pending-signup-runtime');
const { createSignupActivationCoordinator, stableUserId } = require('../signup-activation-coordinator');
const { createUserStorageLifecycle } = require('../user-storage-lifecycle');
const { createMasterDouble } = require('./helpers/master-double.cjs');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const signupId = 'psu_install';
const userId = stableUserId(signupId);
const token = `signup:${signupId}`;

function fixture({ installationId = 'install-1', status = 'VERIFIED', updatedAt = NOW - 3_600_000, staleMs, ledger = new Map(), user = null } = {}) {
  const events = [];
  const port = createMemorySessionPort();
  const errors = [];
  for (const operation of ['reserve', 'renew', 'linkNewAccount']) port.before[operation] = async () => { events.push(operation); };
  const pending = {
    id: signupId, status, email_normalized: 'signup@example.test', username_base: 'signup', password_hash: 'hash',
    password_salt: 'salt', installation_id: installationId, verified_at: new Date(NOW), created_at: new Date(NOW), updated_at: new Date(updatedAt),
  };
  const state = { user, local: user, vault: user?.telegram_chat_id ?? null, openTransaction: false };
  const query = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (text.includes('pg_advisory_lock') && String(params[0]).startsWith('signup-activation')) events.push('lock');
    if (text.includes('pg_advisory_unlock') && String(params[0]).startsWith('signup-activation')) {
      events.push('unlock');
      return { rows: [{ unlocked: state.unlocked ?? true }] };
    }
    if (/^(?:BEGIN|COMMIT)/.test(text)) return { rows: [], command: text.split(' ')[0] };
    // La renovación usa el cliente del cerrojo, con el SQL real.
    if (text.startsWith('SELECT 1 FROM account_installations')) {
      await port.before.renew();
      return { rows: [], rowCount: port.reserved.has(params[0]) ? 1 : 0 };
    }
    if (text.startsWith('UPDATE account_installations SET reserved_until')) {
      const [installation, ttlMs, owner] = params;
      state.renewed = { installationId: installation, token: owner, ttlMs };
      return { rows: [], rowCount: port.reserved.get(installation) === owner ? 1 : 0 };
    }
    if (text.startsWith('SELECT i.user_id FROM account_installations')) {
      return { rows: port.owners.has(params[0]) ? [{ user_id: port.owners.get(params[0]) }] : [] };
    }
    if (text === 'ROLLBACK') return { rows: [], command: state.rollback ?? 'ROLLBACK' };
    if (text.startsWith('SELECT * FROM pending_signups')) return { rows: [{ ...pending }] };
    if (text.startsWith("UPDATE pending_signups SET status='CANCELLED'")) pending.status = 'CANCELLED';
    if (text.startsWith('DELETE FROM account_installations')) {
      events.push('release');
      const [installation, owner] = params;
      const released = port.reserved.get(installation) === owner && port.reserved.delete(installation);
      return { rows: [], rowCount: released ? 1 : 0 };
    }
    const key = params[1];
    if (text.startsWith('SELECT state,external_ref')) return { rows: ledger.has(key) ? [ledger.get(key)] : [] };
    if (text.startsWith('UPDATE auth_provisioning_ledger') && text.includes("state='DONE'")) {
      ledger.set(key, { state: 'DONE', external_ref: JSON.parse(params[2]) });
    }
    if (text.startsWith('SELECT u.id,u.username')) {
      // Solo la forma del SQL: la carrera con la lápida se prueba con PostgreSQL.
      if (state.deleted && /JOIN vaults v .* NOT EXISTS \(SELECT 1 FROM account_tombstones t WHERE t\.user_id=v\.user_id\)/.test(text)) state.vault = null;
      return { rows: state.user ? [{ ...state.user, telegram_chat_id: state.vault, vault_title: 'Vault', vault_created_at: new Date(NOW) }] : [] };
    }
    if (text.startsWith('SELECT email FROM users')) return { rows: [{ email: pending.email_normalized }], rowCount: 1 };
    if (text.startsWith('INSERT INTO user_email_verifications')) return { rows: [{ user_id: userId }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const bridge = {
    adoptOrCreatePasswordUser(input) {
      events.push('user');
      state.local = { id: input.id, username: input.username, email: input.email, password_hash: 'hash', password_salt: 'salt' };
    },
    adoptAuthoritativeUser() {},
    async ensureStorage(id, { vault, beforeCreate }) {
      assert.equal(id, userId);
      if (state.storage) return state.storage({ vault, beforeCreate });
      assert.equal(state.openTransaction, false, 'el alta no bloquea ninguna fila mientras decide la autoridad');
      state.givenVault = vault;
      events.push('storage');
      state.onStorage?.();
      if (vault) return vault;
      await beforeCreate();
      events.push('telegram');
      state.onTelegram?.();
      if (!state.unsavedVault) state.vault = '-1001';
    },
    createSession: async () => { events.push('session'); return 'token'; },
    publicPayload: async () => ({}),
  };
  const coordinator = createSignupActivationCoordinator({
    pool: { query, async connect() {
      let activation = false;
      const client = Object.assign(new EventEmitter(), {
        async query(input, values) {
          const sql = input.text ?? input;
          const params = input.values ?? values;
          if (String(params?.[0]).startsWith('signup-activation')) activation = true;
          if (activation) state.lockClient = client;
          if (activation && state.lockLost) throw new Error('fixture: the lock connection is gone');
          if (activation) await state.beforeQuery?.(String(sql));
          if (activation && /^\s*BEGIN/.test(sql)) state.openTransaction = true;
          if (activation && /^\s*(?:COMMIT|ROLLBACK)/.test(sql)) state.openTransaction = false;
          return query(sql, params);
        },
        release(discard) { if (activation) events.push(discard ? 'client discarded' : 'client released'); },
      });
      return client;
    } },
    service: {
      status: async () => ({ status }),
      async claimActivation({ db }) {
        assert.equal(db, state.lockClient, 'el alta se reclama con el cliente del cerrojo');
        await db.query('BEGIN');
        await db.query("UPDATE pending_signups SET status='ACTIVATING'", [signupId]);
        await db.query('COMMIT');
        events.push('claim');
        return { claimed: true, row: { ...pending } };
      },
      async setActivationState(_id, next, { db, errorCode }) {
        if (errorCode) errors.push(errorCode);
        assert.equal(db, state.lockClient, 'el estado cambia con el cliente del cerrojo');
        await db.query('UPDATE pending_signups SET status=$2', [signupId, next]);
        pending.status = next;
      },
      recoverStaleActivations: async () => 0,
    },
    getBridge: () => bridge,
    flushAuthority: async () => { state.user = state.local && { ...state.local }; },
    installations: createSessionAuthority(port).installations,
    now: () => NOW,
    ...(staleMs && { staleMs }),
  });
  return {
    events, port, pending, ledger, state, errors,
    activate: () => coordinator.activate({ signupId, continuationSecret: 'secret' }),
  };
}

test('reserva, crea, renueva, vincula y libera, en ese orden y dentro de su cerrojo; emite después', async () => {
  const { events, port, state, activate } = fixture({ installationId: ' install-1 ' });
  assert.equal((await activate()).status, 'ACTIVE');
  assert.deepEqual(events, ['lock', 'reserve', 'claim', 'renew', 'user', 'storage', 'renew', 'telegram', 'linkNewAccount', 'release',
    'unlock', 'client released', 'session']);
  const reservation = { installationId: 'install-1', token, userId, ttlMs: 5 * 60_000 };
  assert.deepEqual(port.calls.find(([name]) => name === 'reserve')[1], reservation);
  assert.deepEqual(state.renewed, { installationId: 'install-1', token, ttlMs: 5 * 60_000 });
  assert.equal(port.count('renew'), 0, 'nunca renueva con otro cliente');
  assert.deepEqual(port.calls.find(([name]) => name === 'linkNewAccount')[1],
    { userId, installation: { installationId: 'install-1', token } });
  assert.equal(port.owners.get('install-1'), userId);
  assert.equal(port.reserved.size, 0);

  // El plazo no supera el de una activación abandonada.
  const short = fixture({ staleMs: 90_000 });
  await short.activate();
  assert.equal(short.port.calls.find(([name]) => name === 'reserve')[1].ttlMs, 90_000);
});

test('el ledger solo indica el progreso: el vault se lee de PostgreSQL antes de marcar DONE, y nunca se copia', async () => {
  // Un intento anterior guardó el vault pero no el ledger: se usa el de PostgreSQL, sin Telegram.
  const user = { id: userId, username: 'signup#0001', email: 'signup@example.test', password_hash: 'hash', password_salt: 'salt' };
  const resumed = fixture({ user: { ...user, telegram_chat_id: '-1007' }, ledger: new Map([['vault', { state: 'RUNNING', external_ref: {} }]]) });
  assert.equal((await resumed.activate()).status, 'ACTIVE');
  assert.deepEqual(resumed.state.givenVault, { telegram_chat_id: '-1007', title: 'Vault', created_at: new Date(NOW) });
  assert.equal(resumed.events.includes('telegram'), false);
  assert.deepEqual(resumed.ledger.get('vault'), { state: 'DONE', external_ref: { user_id: userId, telegram_chat_id: '-1007' } });

  // RUNNING o RETRYABLE no prueban un envío ni autorizan otro: decide la autoridad.
  for (const state of ['RUNNING', 'RETRYABLE']) {
    const asked = fixture({ user, ledger: new Map([['vault', { state, external_ref: {} }]]) });
    assert.equal((await asked.activate()).status, 'ACTIVE');
    assert.equal(asked.state.givenVault, null);
  }

  // Si PostgreSQL no lo tiene, no hay DONE. Y un DONE sin vault tampoco termina el alta ni autoriza crear.
  const unsaved = fixture();
  unsaved.state.unsavedVault = true;
  await assert.rejects(unsaved.activate(), { code: 'AUTH_VAULT_DURABILITY_FAILED' });
  assert.notEqual(unsaved.ledger.get('vault')?.state, 'DONE');
  const lost = fixture({ user, ledger: new Map([['vault', { state: 'DONE', external_ref: { telegram_chat_id: '-1007' } }]]) });
  await assert.rejects(lost.activate(), { code: 'AUTH_VAULT_DURABILITY_FAILED' });
  assert.equal(lost.events.includes('storage'), false);
  // Otro proceso borra la cuenta después de `assign`.
  const gone = fixture();
  gone.state.onTelegram = () => { gone.state.deleted = true; };
  await assert.rejects(gone.activate(), { code: 'AUTH_VAULT_DURABILITY_FAILED' });
  assert.notEqual(gone.ledger.get('vault')?.state, 'DONE');
  for (const { pending, events } of [unsaved, lost, gone]) {
    assert.equal(pending.status, 'RETRYABLE');
    assert.deepEqual([events.includes('session'), events.at(-1)], [false, 'client released']);
  }
});

// El ciclo de vida real, con un MASTER que deja de esperar la autorización enseguida.
function storageWithDeadline(state) {
  const vaults = createMemorySessionPort();
  let sends = 0;
  const sealed = Promise.withResolvers();
  const lifecycle = createUserStorageLifecycle({
    validateStoredChatId: Number, masterStorageReady: () => true, storageGroupLimit: 450,
    verifyPrivateUserStorageGroup() {}, ensurePrivateUserStorageBotAbsent() {}, ensureEmptyIndexForStorage() {},
    vaults: createSessionAuthority(vaults).vaults, logger: {},
    createPrivateUserStorageGroup: createMasterDouble({
      callbackMs: 20, sealed: async () => sealed.resolve(), send: async () => { sends += 1; return { botApiChatId: -1001 }; },
    }),
  });
  state.storage = options => lifecycle.ensureAssigned({ id: userId, username: 'signup' }, options);
  return { sealed: sealed.promise, begins: () => vaults.count('begin'), sends: () => sends };
}

test('P2: si vence el plazo durante SELECT 1, el alta termina y su respuesta tardía no inicia la renovación', { timeout: 10_000 }, async () => {
  const { events, port, pending, state, activate } = fixture();
  const storage = storageWithDeadline(state);
  const answer = Promise.withResolvers();
  let checks = 0;
  state.beforeQuery = async sql => { if (sql === 'SELECT 1' && ++checks === 2) await answer.promise; };
  await assert.rejects(activate(), { code: 'MASTER_DEADLINE_EXCEEDED' });
  assert.equal(checks, 2);
  assert.deepEqual(events.slice(-3), ['release', 'unlock', 'client released']);
  // La siguiente ejecución de la misma alta usa el mismo token.
  port.reserved.set('install-1', token);
  const before = events.length;
  answer.resolve();
  for (let i = 0; i < 20; i++) await turn();
  assert.deepEqual(events.slice(before), [], 'la renovación abandonada no empieza');
  assert.deepEqual([pending.status, storage.begins(), storage.sends()], ['RETRYABLE', 0, 0]);
});

test('P2: si vence el plazo con la renovación empezada, el alta la espera antes de ROLLBACK, release y unlock', { timeout: 10_000 }, async () => {
  for (const fails of [false, true]) {
    const { events, port, state, activate } = fixture();
    const storage = storageWithDeadline(state);
    const answer = Promise.withResolvers();
    const sent = [];
    let renewals = 0;
    port.before.renew = async () => {
      events.push('renew');
      if (++renewals !== 2) return;
      await answer.promise;
      if (fails) throw new Error('fixture: renewal failed');
    };
    state.beforeQuery = async sql => { if (renewals === 2) sent.push(sql); };
    let settled = false;
    const run = activate().finally(() => { settled = true; });
    run.catch(() => {});
    await storage.sealed;
    for (let i = 0; i < 20; i++) await turn();
    assert.deepEqual([settled, events.at(-1), sent], [false, 'renew', []], 'nada se mezcla con la renovación');
    answer.resolve();
    await assert.rejects(run, { code: 'MASTER_DEADLINE_EXCEEDED' });
    assert.deepEqual(events.slice(-3), ['release', 'unlock', 'client released']);
    assert.equal(port.reserved.size, 0);
    assert.deepEqual([storage.begins(), storage.sends()], [0, 0]);
  }
});

test('un intento pendiente deja el alta RETRYABLE y recuperable, sin un código nuevo visible', async () => {
  const { pending, state, port, errors, events, activate } = fixture();
  state.onStorage = () => { throw new Error('A previous creation of this private storage has not been confirmed yet.'); };
  await assert.rejects(activate(), error => error.code === undefined);
  assert.equal(pending.status, 'RETRYABLE');
  assert.deepEqual(errors, ['SIGNUP_ACTIVATION_FAILED']);
  assert.deepEqual([port.reserved.size, events.at(-1)], [0, 'client released']);
  // Encontrado el grupo, la misma alta termina.
  state.onStorage = () => { state.vault = '-1001'; };
  assert.equal((await activate()).status, 'ACTIVE');
});

test('un alta ACTIVATING reciente responde pendiente sin reservar ni liberar, aunque la instalación sea de otro', async () => {
  for (const status of ['ACTIVATING', 'PROVISIONING']) {
    const { events, port, pending, activate } = fixture({ status, updatedAt: NOW - 1000 });
    port.owners.set('install-1', 'usr_other');
    assert.deepEqual(await activate(), { status, signup_pending: true });
    assert.deepEqual(events, ['lock', 'unlock', 'client released']);
    assert.equal(pending.status, status);
  }
});

test('otro dueño es permanente y otra reserva es reintentable: ninguna crea la cuenta ni el grupo', async () => {
  for (const [prepare, code, status] of [
    [port => port.owners.set('install-1', 'usr_other'), 'INSTALLATION_CONFLICT', 'CANCELLED'],
    [port => port.reserved.set('install-1', 'oauth:other'), 'INSTALLATION_CLAIM_BUSY', 'RETRYABLE'],
  ]) {
    const { events, port, pending, activate } = fixture();
    prepare(port);
    await assert.rejects(activate(), { code });
    assert.equal(pending.status, status);
    assert.deepEqual(events, ['lock', 'reserve', 'release', 'unlock', 'client released']);
    assert.deepEqual([...port.reserved], code === 'INSTALLATION_CLAIM_BUSY' ? [['install-1', 'oauth:other']] : []);
  }
});

test('un fallo de PG al reservar no significa «libre»; se intenta liberar y el alta puede reintentarse', async () => {
  const { events, port, pending, activate } = fixture();
  port.before.reserve = async () => { throw new Error('fixture: lost COMMIT acknowledgement'); };
  await assert.rejects(activate(), { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  assert.deepEqual(events, ['lock', 'release', 'unlock', 'client released']);
  assert.equal(pending.status, 'RETRYABLE');

  const invalid = fixture();
  invalid.port.before.reserve = async () => { throw Object.assign(new Error('x'), { code: 'INSTALLATION_ID_INVALID' }); };
  await assert.rejects(invalid.activate(), { code: 'INSTALLATION_ID_INVALID' });
  assert.equal(invalid.pending.status, 'CANCELLED');
});

test('una reserva perdida detiene el alta antes de Telegram y no toca la reserva ajena', async () => {
  // Se pierde antes de crear la cuenta o, ya creada, antes de Telegram.
  for (const [lostAt, steps] of [[1, ['renew']], [2, ['renew', 'user', 'storage', 'renew']]]) {
    const { events, port, pending, state, activate } = fixture();
    let renewals = 0;
    port.before.renew = async () => {
      events.push('renew');
      if (++renewals === lostAt) port.reserved.set('install-1', 'oauth:rival');
    };
    await assert.rejects(activate(), { code: 'INSTALLATION_CLAIM_BUSY' });
    assert.deepEqual(events, ['lock', 'reserve', 'claim', ...steps, 'release', 'unlock', 'client released']);
    assert.equal(Boolean(state.local), lostAt === 2);
    assert.equal(port.reserved.get('install-1'), 'oauth:rival');
    assert.equal(pending.status, 'RETRYABLE');
  }
});

test('sin la conexión de su cerrojo, una ejecución no cambia el estado, no renueva, no crea y no suelta la reserva', async () => {
  // Otra ejecución de la misma alta, con el mismo token, puede estar usando la reserva y el estado.
  for (const step of ['reserve', 'telegram']) {
    for (const permanent of [false, true]) {
      const { events, port, pending, state, activate } = fixture();
      const lose = () => {
        state.lockLost = true;
        pending.status = 'PROVISIONING';
      };
      if (step === 'reserve') port.before.reserve = async () => { events.push('reserve'); lose(); };
      else state.onTelegram = () => { lose(); throw Object.assign(new Error('fixture: Telegram'), permanent && { code: 'INSTALLATION_CONFLICT' }); };
      await assert.rejects(activate());
      assert.deepEqual(events, step === 'reserve'
        ? ['lock', 'reserve', 'client discarded']
        : ['lock', 'reserve', 'claim', 'renew', 'user', 'storage', 'renew', 'telegram', 'client discarded']);
      assert.equal(port.reserved.get('install-1'), token);
      assert.equal(pending.status, 'PROVISIONING');
    }
  }
  // La pierde mientras espera el almacenamiento: no renueva la reserva de la otra ejecución ni crea el grupo.
  const { events, port, state, activate } = fixture();
  state.onStorage = () => { state.lockLost = true; };
  await assert.rejects(activate());
  assert.deepEqual(events.slice(events.indexOf('storage')), ['storage', 'client discarded']);
  assert.equal(port.reserved.get('install-1'), token);
});

test('si PG corta la espera del cerrojo de otra ejecución, no escribe, no libera ni desbloquea, y descarta el cliente', async () => {
  for (const permanent of [false, true]) {
    const { events, port, pending, ledger, state, activate } = fixture({ status: 'PROVISIONING' });
    port.reserved.set('install-1', token); // La otra ejecución sigue viva, con el mismo token.
    const error = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: permanent ? 'INSTALLATION_CONFLICT' : '57014',
    });
    const sent = [];
    // La conexión sigue sirviendo: solo falla esa consulta.
    state.beforeQuery = async sql => {
      sent.push(sql);
      if (sql.includes('pg_advisory_lock')) throw error;
    };
    await assert.rejects(activate(), actual => actual === error);
    assert.equal(sent.length, 1, `no envía nada más: ${sent.slice(1)}`);
    assert.deepEqual(events, ['client discarded']);
    assert.equal(port.reserved.get('install-1'), token);
    assert.deepEqual([pending.status, ledger.size], ['PROVISIONING', 0]);
  }
});

test('sin ROLLBACK o desbloqueo confirmados, el cliente se descarta y se conserva el error original', async () => {
  const original = Object.assign(new Error('fixture: original'), { code: 'ORIGINAL' });

  // La reclamación deja su transacción abierta y ROLLBACK tampoco se confirma: no se usa ese cliente para nada más.
  for (const rollback of ['rejects', 'unconfirmed']) {
    const open = fixture();
    let failed = false;
    open.state.beforeQuery = async sql => {
      if (sql.includes("'ACTIVATING'")) { failed = true; throw original; }
      if (failed && rollback === 'rejects') throw new Error('current transaction is aborted');
    };
    if (rollback === 'unconfirmed') open.state.rollback = 'COMMIT';
    await assert.rejects(open.activate(), error => error === original);
    assert.deepEqual(open.events, ['lock', 'reserve', 'client discarded'], rollback);
    assert.equal(open.port.reserved.get('install-1'), token);
    assert.equal(open.pending.status, 'VERIFIED');
  }

  for (const unlock of ['rejects', 'false']) {
    for (const fails of [true, false]) {
      const { events, port, pending, state, activate } = fixture();
      if (fails) state.onTelegram = () => { throw original; };
      if (unlock === 'false') state.unlocked = false;
      else state.beforeQuery = async sql => { if (sql.includes("AS unlocked")) throw new Error('fixture: unlock failed'); };
      // El alta ya quedó confirmada: no poder desbloquear solo cuesta esa conexión.
      if (fails) await assert.rejects(activate(), error => error === original);
      else assert.equal((await activate()).status, 'ACTIVE');
      assert.equal(events.includes('client discarded'), true, `${unlock}: el cerrojo no vuelve al pool`);
      assert.equal(events.includes('client released'), false);
      assert.equal(port.reserved.size, 0, 'con el cerrojo, la reserva sí se libera');
      assert.equal(pending.status, fails ? 'RETRYABLE' : 'ACTIVE');
    }
  }
});

test('reclamar el alta o cambiar su estado exige el cliente del cerrojo; nunca usa el pool', async () => {
  let used = 0;
  const use = async () => { used += 1; return { rows: [{}], release() {}, query: use }; };
  const runtime = createPendingSignupRuntime({
    pool: { query: use, connect: use }, keyring: { key: Buffer.alloc(32, 7), keyVersion: 1 },
    env: { BEATGALER_SIGNUP_PEPPER: 'activation-fixture-pepper-32-bytes' },
  });
  const required = { code: 'SIGNUP_LOCK_CLIENT_REQUIRED' };
  for (const db of [undefined, null]) {
    await assert.rejects(runtime.claimActivation({ signupId, continuationSecret: 'secret', db }), required);
    await assert.rejects(runtime.setActivationState(signupId, 'RETRYABLE', { errorCode: 'X', db }), required);
  }
  await assert.rejects(runtime.setActivationState(signupId, 'ACTIVE'), required);
  assert.equal(used, 0);
});

test('un alta con su vínculo ya confirmado reanuda sin reservar de nuevo; si otro lo tiene, no lo quita', async () => {
  const resumed = fixture();
  resumed.port.owners.set('install-1', userId);
  assert.equal((await resumed.activate()).status, 'ACTIVE');
  assert.equal(resumed.port.reserved.size, 0);

  // El último paso ya consta como hecho, pero el vínculo no existe.
  const user = { id: userId, username: 'signup#0001', email: 'signup@example.test', password_hash: 'hash', password_salt: 'salt', telegram_chat_id: '-1001' };
  const done = ref => ({ state: 'DONE', external_ref: ref });
  const missing = fixture({ user, ledger: new Map([
    ['user', done({ username: user.username })], ['vault', done({ telegram_chat_id: '-1001' })], ['installation', done({})],
  ]) });
  await assert.rejects(missing.activate(), { code: 'INSTALLATION_DURABILITY_FAILED' });
  assert.equal(missing.pending.status, 'RETRYABLE');
  assert.equal(missing.events.includes('session'), false);

  // Telegram tardó más que el plazo: el vínculo final exige la reserva.
  const late = fixture();
  late.port.before.linkNewAccount = async () => { late.port.reserved.delete('install-1'); late.port.owners.set('install-1', 'usr_other'); };
  await assert.rejects(late.activate(), { code: 'INSTALLATION_CONFLICT' });
  assert.equal(late.port.owners.get('install-1'), 'usr_other');
  assert.equal(late.events.includes('session'), false);
});
