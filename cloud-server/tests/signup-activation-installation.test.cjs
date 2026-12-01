'use strict';

// E3b: la activación reserva la instalación antes de crear la cuenta, la renueva justo antes de Telegram y conserva su
// cerrojo hasta después de liberarla. Los bloqueos y las caídas reales se prueban con PostgreSQL.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createSessionAuthority } = require('../session-authority');
const { createSignupActivationCoordinator, stableUserId } = require('../signup-activation-coordinator');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const signupId = 'psu_install';
const userId = stableUserId(signupId);
const token = `signup:${signupId}`;

function fixture({ installationId = 'install-1', status = 'VERIFIED', updatedAt = NOW - 3_600_000, staleMs, ledger = new Map(), user = null } = {}) {
  const events = [];
  const port = createMemorySessionPort();
  for (const operation of ['reserve', 'renew', 'linkNewAccount', 'release']) port.before[operation] = async () => { events.push(operation); };
  const pending = {
    id: signupId, status, email_normalized: 'signup@example.test', username_base: 'signup', password_hash: 'hash',
    password_salt: 'salt', installation_id: installationId, verified_at: new Date(NOW), created_at: new Date(NOW), updated_at: new Date(updatedAt),
  };
  const state = { user, local: user };
  const query = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (text.includes('pg_advisory_lock') && String(params[0]).startsWith('signup-activation')) events.push('lock');
    if (text.includes('pg_advisory_unlock') && String(params[0]).startsWith('signup-activation')) events.push('unlock');
    if (text.startsWith('SELECT * FROM pending_signups')) return { rows: [{ ...pending }] };
    if (text.startsWith("UPDATE pending_signups SET status='CANCELLED'")) pending.status = 'CANCELLED';
    const key = params[1];
    if (text.startsWith('SELECT state,external_ref')) return { rows: ledger.has(key) ? [ledger.get(key)] : [] };
    if (text.startsWith('UPDATE auth_provisioning_ledger') && text.includes("state='DONE'")) {
      ledger.set(key, { state: 'DONE', external_ref: JSON.parse(params[2]) });
    }
    if (text.startsWith('SELECT u.id,u.username')) return { rows: state.user ? [{ ...state.user }] : [] };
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
    async ensureStorage(id, { beforeCreate }) {
      assert.equal(id, userId);
      events.push('storage');
      await beforeCreate();
      events.push('telegram');
      state.local = { ...state.local, telegram_chat_id: '-1001' };
    },
    createSession: async () => { events.push('session'); return 'token'; },
    publicPayload: async () => ({}),
  };
  const coordinator = createSignupActivationCoordinator({
    pool: { query, async connect() {
      let activation = false;
      return {
        query(sql, params) {
          if (String(params?.[0]).startsWith('signup-activation')) activation = true;
          return query(sql, params);
        },
        release() { if (activation) events.push('client released'); },
      };
    } },
    service: {
      status: async () => ({ status }),
      async claimActivation() { events.push('claim'); return { claimed: true, row: { ...pending } }; },
      async setActivationState(_id, next) { pending.status = next; },
      recoverStaleActivations: async () => 0,
    },
    getBridge: () => bridge,
    flushAuthority: async () => { state.user = state.local && { ...state.local }; },
    installations: createSessionAuthority(port).installations,
    now: () => NOW,
    ...(staleMs && { staleMs }),
  });
  return {
    events, port, pending, ledger, state,
    activate: () => coordinator.activate({ signupId, continuationSecret: 'secret' }),
  };
}

test('reserva, crea, renueva, vincula y libera, en ese orden y dentro de su cerrojo; emite después', async () => {
  const { events, port, activate } = fixture({ installationId: ' install-1 ' });
  assert.equal((await activate()).status, 'ACTIVE');
  assert.deepEqual(events, ['lock', 'reserve', 'claim', 'user', 'storage', 'renew', 'telegram', 'linkNewAccount', 'release',
    'unlock', 'client released', 'session']);
  const reservation = { installationId: 'install-1', token, userId, ttlMs: 5 * 60_000 };
  assert.deepEqual(port.calls.find(([name]) => name === 'reserve')[1], reservation);
  assert.deepEqual(port.calls.find(([name]) => name === 'renew')[1], reservation);
  assert.deepEqual(port.calls.find(([name]) => name === 'linkNewAccount')[1],
    { userId, installation: { installationId: 'install-1', token } });
  assert.equal(port.owners.get('install-1'), userId);
  assert.equal(port.reserved.size, 0);

  // El plazo no supera el de una activación abandonada.
  const short = fixture({ staleMs: 90_000 });
  await short.activate();
  assert.equal(short.port.calls.find(([name]) => name === 'reserve')[1].ttlMs, 90_000);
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
  const { events, port, pending, activate } = fixture();
  port.before.renew = async () => { events.push('renew'); port.reserved.set('install-1', 'oauth:rival'); };
  await assert.rejects(activate(), { code: 'INSTALLATION_CLAIM_BUSY' });
  assert.deepEqual(events.slice(events.indexOf('storage')), ['storage', 'renew', 'release', 'unlock', 'client released']);
  assert.equal(port.reserved.get('install-1'), 'oauth:rival');
  assert.equal(pending.status, 'RETRYABLE');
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
