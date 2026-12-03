'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createIdentityTransactions } = require('../identity-transaction');
const { createUserCommand } = require('../identity-command');
const { createIdentityVaults } = require('../identity-vaults');
const { deterministicId } = require('../legacy-import-executor');

const userId = 'unit-user';
const attemptId = '12345678-abcd-4abc-8abc-123456789abc';
const another = '22345678-abcd-4abc-8abc-123456789abc';
const chatId = '-1001234567890';
const at = new Date('2026-12-01T12:34:56.789Z');
const vault = { telegram_chat_id: chatId, title: 'Vault', created_at: at };
const base = { userId, attemptId };
// E5 §4.3: begin exige una admisión cerrada; aquí, la sesión viva del actor.
const beginInput = { ...base, limit: 450, admission: { kind: 'account', proof: { sessionHash: 'c'.repeat(64) } } };
const assignInput = { ...base, chatId, title: vault.title, createdAt: at.getTime() };
const unavailable = { code: 'SESSION_AUTHORITY_UNAVAILABLE', message: 'SESSION_AUTHORITY_UNAVAILABLE' };
const aborted = { code: 'IDENTITY_TX_ABORTED', message: 'IDENTITY_TX_ABORTED' };
const invalid = { code: 'SESSION_INVALID', message: 'SESSION_INVALID' };
const uncertain = { code: 'IDENTITY_COMMIT_INDETERMINATE', message: 'IDENTITY_COMMIT_INDETERMINATE' };

function poolDouble(options = {}) {
  let saved = {
    vault: options.vault ?? null, otherOwner: options.otherOwner ?? null,
    attempt: options.attempt ?? null, stamp: options.stamp ?? null,
  };
  let reads = 0;
  let held = 0;
  let connections = 0;
  const steps = [];
  const releases = [];
  const assignments = [];
  const vaultInserts = [];
  const secretError = (code = 'XX000') => Object.assign(new Error('private SQL detail'), { code, detail: chatId });
  const rows = (...result) => ({ rows: result, rowCount: result.length });
  const noVault = { telegram_chat_id: null, title: null, created_at: null };

  const pool = {
    async query(_sql, values) {
      reads++;
      assert.deepEqual(values, [userId]);
      if (options.fail === 'read') throw secretError();
      return !options.tombstone && saved.vault ? rows(saved.vault) : rows();
    },
    async connect() {
      assert.equal(held++, 0, 'no checkout inside another transaction');
      const witness = ++connections > (options.witnessAfter ?? 1);
      const state = structuredClone(saved);
      const client = new EventEmitter();
      return Object.assign(client, {
        release(error) {
          held--;
          releases.push(Boolean(error));
        },
        async query(sql) {
          if (sql === 'BEGIN ISOLATION LEVEL READ COMMITTED') return { command: 'BEGIN' };
          if (sql === 'ROLLBACK') return { command: 'ROLLBACK' };
          if (sql === 'COMMIT') {
            steps.push('commit');
            if (options.ack !== 'unapplied') saved = state;
            if (options.ack) {
              options.afterCommit?.(saved);
              throw secretError('ECONNRESET');
            }
            return { command: 'COMMIT' };
          }
          const { text, values } = sql;
          if (text.startsWith('SELECT set_config')) return rows({});
          let step;
          let result;
          if (text.startsWith('SELECT id FROM users')) {
            step = 'lock';
            result = options.absent ? rows() : rows({});
          } else if (text.startsWith('SELECT 1 FROM users')) {
            step = 'live';
            result = options.tombstone ? rows() : rows({});
          } else if (text.includes('FROM auth_sessions s JOIN users u')) {
            step = 'admit';
            result = options.revoked ? rows() : rows({ session_key_hash: 'c'.repeat(64) });
          } else if (text.includes('pg_advisory_xact_lock')) {
            // E5 §3.2: only the two-integer key (2, 0) is the capacity; any other take is a different step.
            const twoKey = text === 'SELECT pg_advisory_xact_lock($1::integer, $2::integer)';
            step = twoKey && JSON.stringify(values) === '[2,0]' ? 'capacity' : `other-lock:${JSON.stringify(values ?? [])}`;
            result = rows({});
          } else if (text.includes(' AS occupied')) {
            step = 'begin-state';
            result = rows({ ...(state.vault ?? noVault), attempt_id: state.attempt?.attempt_id ?? null,
              occupied: String(options.occupied ?? 0) });
          } else if (text.startsWith('INSERT INTO vault_creations')) {
            step = 'insert-attempt';
            assert.deepEqual(values, [userId, attemptId]);
            state.attempt = { attempt_id: values[1], created_chat_id: null };
            result = rows({});
          } else if (text.startsWith('INSERT INTO vaults')) {
            step = 'insert-vault';
            vaultInserts.push(text);
            assignments.push(values);
            if (state.vault || state.otherOwner) result = rows();
            else {
              state.vault = { telegram_chat_id: values[2], title: values[3], created_at: values[4] ?? at };
              result = rows({});
            }
          } else if (text.includes(' AS other_owner')) {
            step = 'assign-state';
            result = rows({ ...(state.vault ?? noVault), other_owner: state.otherOwner });
          } else if (text.startsWith('UPDATE vault_creations')) {
            step = 'evidence';
            if (state.attempt?.attempt_id === values[1]
                && (state.attempt.created_chat_id === null || state.attempt.created_chat_id === values[2])) {
              state.attempt.created_chat_id = values[2];
              result = rows({});
            } else result = rows();
          } else if (text.startsWith('SELECT attempt_id, created_chat_id')) {
            step = 'attempt-witness';
            result = state.attempt ? rows(state.attempt) : rows();
          } else if (/^(DELETE FROM|SELECT 1 FROM) vault_creations/.test(text)) {
            const deleting = text.startsWith('DELETE');
            step = deleting ? 'delete' : 'cancel-witness';
            if (!state.vault && state.attempt?.attempt_id === values[1] && state.attempt.created_chat_id === null) {
              if (deleting) state.attempt = null;
              result = rows({});
            } else result = rows();
          } else if (text.startsWith('UPDATE users SET identity_command_id')) {
            step = 'stamp';
            state.stamp = values[1];
            result = rows({});
          } else if (text.startsWith('SELECT identity_command_id')) {
            step = 'witness-id';
            result = rows({ identity_command_id: state.stamp });
          } else assert.fail('unexpected database operation');

          steps.push(witness ? 'w:' + step : step);
          if (options.fail === step) throw secretError(options.sqlCode);
          const deadlock = options.deadlock;
          if (step === deadlock?.step) {
            delete options.deadlock;
            deadlock.change(saved);
            const { DatabaseError } = require('pg');
            throw Object.assign(new DatabaseError('deadlock', 8, 'error'), { severity: 'ERROR', code: '40P01' });
          }
          if (options.badCount?.[0] === step) result.rowCount = options.badCount[1];
          return result;
        },
      });
    },
  };
  const transactions = createIdentityTransactions({ pool });
  // The legacy queue can fail for another user. It must never gate a confirmed vault chat.
  transactions.flush = async () => { throw new Error('unrelated legacy flush failure'); };
  const api = createIdentityVaults({ pool, transactions, creationOpen: options.creationOpen ?? true });
  return { api, pool, steps, releases, assignments, vaultInserts, saved: () => saved, reads: () => reads, held: () => held };
}

const attempt = (id = attemptId, chat = null) => ({ attempt_id: id, created_chat_id: chat });
const assigned = { status: 'assigned', vault };
const conflict = { status: 'conflict' };

test('missingUser recibe cero argumentos tanto sin fila como con una cuenta invalidada', async () => {
  for (const locked of [false, true]) {
    const sql = [];
    const tx = {
      async query(text) {
        sql.push(text);
        return { rowCount: sql.length === 1 && locked ? 1 : 0 };
      },
    };
    const command = createUserCommand({ run: work => work(tx) }, unavailable.code);
    const received = await command(userId, { missingUser: (...args) => args }, () => assert.fail('cuenta invalidada'));
    assert.equal(received.length, 0, 'missingUser no recibe la transacción');
    assert.equal(sql.length, locked ? 2 : 1);
  }
});

test('read distingue vault, ausencia, lápida y error de PG sin exponer detalle', async () => {
  assert.deepEqual(await poolDouble({ vault }).api.read(userId), vault);
  assert.equal(await poolDouble().api.read(userId), null);
  assert.equal(await poolDouble({ vault, tombstone: true }).api.read(userId), null);
  await assert.rejects(poolDouble({ fail: 'read' }).api.read(userId), unavailable);
});

test('begin bloquea usuario, comprueba lápida, bloquea capacidad y decide assigned/pending/full/create', async () => {
  for (const [options, expected] of [
    [{ vault, attempt: attempt(), occupied: 450 }, assigned],
    [{ attempt: attempt(), occupied: 450 }, { status: 'pending' }],
    [{ attempt: attempt(another) }, { status: 'pending' }],
    [{ occupied: 450 }, { status: 'full' }],
    [{ occupied: 449 }, { status: 'create' }],
  ]) {
    const db = poolDouble(options);
    assert.deepEqual(await db.api.begin(beginInput), expected);
    const insert = expected.status === 'create' ? ['insert-attempt'] : [];
    assert.deepEqual(db.steps, ['lock', 'live', 'admit', 'capacity', 'begin-state', ...insert, 'stamp', 'commit']);
    assert.equal(db.held(), 0);
    assert.deepEqual(db.releases, [false]);
  }
});

test('con la creación cerrada, begin no autoriza ni guarda nada; leer, adoptar y cancelar siguen funcionando', async () => {
  for (const creationOpen of [false, 'true', 1]) {
    for (const [options, status] of [
      [{}, 'closed'], [{ occupied: 450 }, 'full'], [{ attempt: attempt(another) }, 'pending'], [{ vault, attempt: attempt() }, 'assigned'],
    ]) {
      const db = poolDouble({ ...options, creationOpen });
      assert.equal((await db.api.begin(beginInput)).status, status);
      assert.equal(db.steps.includes('insert-attempt'), false);
      assert.deepEqual(db.saved().attempt, options.attempt ?? null);
    }
  }
  const db = poolDouble({ creationOpen: false });
  assert.deepEqual(await db.api.assign({ ...assignInput, attemptId: undefined }), assigned);
  assert.deepEqual(await db.api.read(userId), vault);
  assert.equal(await poolDouble({ attempt: attempt(), creationOpen: false }).api.cancel(base), true);
  // Sin la opción, también está cerrada.
  const { pool } = poolDouble();
  const closed = createIdentityVaults({ pool, transactions: createIdentityTransactions({ pool }) });
  assert.deepEqual(await closed.begin(beginInput), { status: 'closed' });
});

test('begin no llega a capacidad con lápida ni sin usuario y aborta cuando no inserta exactamente una fila', async () => {
  for (const options of [{ tombstone: true }, { absent: true }]) {
    const db = poolDouble(options);
    await assert.rejects(db.api.begin(beginInput), invalid);
    assert.deepEqual(db.steps, options.absent ? ['lock'] : ['lock', 'live']);
  }
  for (const badCount of [['insert-attempt', 0], ['insert-attempt', 2], ['begin-state', 0], ['stamp', 0]]) {
    const db = poolDouble({ badCount });
    await assert.rejects(db.api.begin(beginInput), aborted);
    assert.equal(db.saved().attempt, null);
    assert.equal(db.held(), 0);
  }
});

test('assign inserta los valores del escritor y lee en otra sentencia; conserva el vault si ya existe', async () => {
  for (const [options, result] of [
    [{}, assigned], [{ vault }, assigned],
    [{ vault: { ...vault, telegram_chat_id: '-10041' } }, conflict],
    [{ otherOwner: 'other' }, conflict],
  ]) {
    const db = poolDouble({ ...options, attempt: attempt() });
    let outcome;
    await assert.doesNotReject(async () => { outcome = await db.api.assign(assignInput); });
    assert.deepEqual(outcome, result);
    assert.deepEqual(db.steps, ['lock', 'live', 'insert-vault', 'assign-state', 'evidence', 'stamp', 'commit']);
    assert.deepEqual(db.saved().attempt, attempt(attemptId, chatId));
    assert.deepEqual(db.saved().vault, options.vault ?? (options.otherOwner ? null : vault));
    assert.deepEqual(db.assignments[0], [deterministicId('vlt', userId, chatId), userId, chatId, 'Vault', at]);
    assert.match(db.vaultInserts[0], /index_bootstrap_pending, updated_at\)\s+VALUES [^\n]+, true, now\(\)\)/);
    assert.match(db.vaultInserts[0], /ON CONFLICT DO NOTHING/);
    assert.equal(db.held(), 0);
  }
});

test('assign rechaza intento ajeno, evidencia distinta y recuentos inválidos sin confirmar un vault', async () => {
  for (const options of [
    { attempt: attempt(another) }, { attempt: attempt(attemptId, '-10042') },
    { attempt: attempt(), badCount: ['evidence', 2] }, { badCount: ['insert-vault', 2] },
    { badCount: ['assign-state', 0] }, { attempt: attempt(), badCount: ['stamp', 2] },
  ]) {
    const db = poolDouble(options);
    await assert.rejects(db.api.assign(assignInput), aborted);
    assert.equal(db.saved().vault, null);
    assert.deepEqual(db.saved().attempt, options.attempt ?? null);
    assert.equal(db.held(), 0);
  }
  const absent = poolDouble({ absent: true, attempt: attempt() });
  await assert.rejects(absent.api.assign(assignInput), invalid);
  assert.deepEqual(absent.steps, ['lock']);
});

test('assign guarda evidencia con lápida antes de rechazar; sin intento no escribe', async () => {
  for (const ack of [undefined, 'applied', 'unapplied']) {
    const db = poolDouble({ tombstone: true, attempt: attempt(), ack });
    await assert.rejects(db.api.assign(assignInput), ack === 'unapplied' ? uncertain : invalid);
    assert.deepEqual(db.saved().attempt, attempt(attemptId, ack === 'unapplied' ? null : chatId));
    assert.equal(db.saved().vault, null);
    assert.deepEqual(db.steps.slice(0, 5), ['lock', 'live', 'evidence', 'stamp', 'commit']);
    assert.equal(db.held(), 0);
  }
  const db = poolDouble({ tombstone: true });
  await assert.rejects(db.api.assign({ userId, chatId }), invalid);
  assert.deepEqual(db.steps, ['lock', 'live']);
});

test('cancel solo borra un intento propio sin evidencia ni vault, también con lápida', async () => {
  for (const [options, deleted] of [
    [{ attempt: attempt() }, true],
    [{ attempt: attempt(), tombstone: true }, true],
    [{ attempt: attempt(another) }, false],
    [{ attempt: attempt(attemptId, chatId) }, false],
    [{ attempt: attempt(), vault }, false],
    [{}, false],
  ]) {
    const db = poolDouble(options);
    assert.equal(await db.api.cancel(base), deleted);
    assert.deepEqual(db.steps, ['lock', 'live', 'delete', 'stamp', 'commit']);
    assert.deepEqual(db.saved().attempt, deleted ? null : options.attempt ?? null);
    assert.equal(db.held(), 0);
  }
  const db = poolDouble({ attempt: attempt(), badCount: ['delete', 2] });
  await assert.rejects(db.api.cancel(base), aborted);
  assert.deepEqual(db.saved().attempt, attempt());
});

test('un acuse perdido usa un cliente nuevo y distingue los tres efectos aplicados de los no aplicados', async () => {
  for (const ack of ['applied', 'unapplied']) {
    for (const [method, input, options, expected, check] of [
      ['begin', beginInput, {}, { status: 'create' }, 'attempt-witness'],
      ['begin', beginInput, { vault }, assigned, 'witness-id'],
      ['begin', beginInput, { attempt: attempt(another) }, { status: 'pending' }, 'witness-id'],
      ['begin', beginInput, { occupied: 450 }, { status: 'full' }, 'witness-id'],
      ['begin', beginInput, { creationOpen: false }, { status: 'closed' }, 'witness-id'],
      ['cancel', base, { attempt: attempt(), tombstone: true }, true, 'attempt-witness'],
      ['cancel', base, { attempt: attempt(another), tombstone: true }, false, 'cancel-witness'],
      ['assign', assignInput, { attempt: attempt() }, assigned, 'assign-state'],
      ['assign', assignInput, { attempt: attempt(), otherOwner: 'other' }, conflict, 'assign-state'],
      ['cancel', base, { attempt: attempt() }, true, 'attempt-witness'],
      ['cancel', base, { attempt: attempt(), vault }, false, 'cancel-witness'],
    ]) {
      const db = poolDouble({ ...options, ack });
      const action = db.api[method](input);
      if (ack === 'applied') assert.deepEqual(await action, expected);
      else await assert.rejects(action, uncertain);
      assert.deepEqual(db.releases, [true, false]);
      assert.equal(db.held(), 0);
      assert.equal(db.steps.filter(step => step === 'commit').length, 1);
      assert.deepEqual(db.steps.slice(db.steps.indexOf('w:lock'), db.steps.indexOf('w:lock') + 2), ['w:lock', 'w:witness-id']);
      assert.equal(db.steps.includes('w:' + check), ack === 'applied' || check === 'witness-id');
    }
  }
});

test('si el reintento cambia el resultado y después se pierde el acuse, el testigo comprueba el último resultado', async () => {
  for (const [method, input, options, change, expected] of [
    ['begin', beginInput, {}, state => { state.vault = vault; }, assigned],
    ['assign', assignInput, { attempt: attempt() }, state => { state.otherOwner = 'other'; }, conflict],
    ['cancel', base, { attempt: attempt() }, state => { state.vault = vault; }, false],
  ]) {
    const db = poolDouble({ ...options, deadlock: { step: 'stamp', change }, ack: 'applied', witnessAfter: 2 });
    assert.deepEqual(await db.api[method](input), expected);
    assert.equal(db.steps.filter(step => step === 'stamp').length, 2);
    assert.equal(db.steps.filter(step => step === 'commit').length, 1);
    assert.equal(db.held(), 0);
  }
});

test('el ID del COMMIT solo no confirma evidencia incorrecta, otro resultado ni un cancel revertido', async () => {
  for (const [method, input, options, alter] of [
    ['begin', beginInput, {}, state => { state.attempt = attempt(another); }],
    ['begin', beginInput, {}, state => { state.stamp = another; }],
    ['assign', assignInput, { attempt: attempt() }, state => { state.attempt.created_chat_id = '-10042'; }],
    ['assign', assignInput, { attempt: attempt() }, state => { state.attempt.attempt_id = another; }],
    ['assign', assignInput, { attempt: attempt() }, state => { state.vault.telegram_chat_id = '-10042'; }],
    ['assign', assignInput, { attempt: attempt() }, state => { state.vault.title = 'different'; }],
    ['assign', assignInput, { attempt: attempt() }, state => { state.vault.created_at = new Date(at.getTime() + 1); }],
    ['assign', assignInput, { attempt: attempt(), otherOwner: 'other' }, state => { state.otherOwner = null; }],
    ['assign', assignInput, { attempt: attempt(), tombstone: true }, state => { state.attempt.created_chat_id = null; }],
    ['cancel', base, { attempt: attempt() }, state => { state.attempt = attempt(); }],
    ['cancel', base, { attempt: attempt(), vault }, state => { state.vault = null; }],
  ]) {
    const db = poolDouble({ ...options, ack: 'applied', afterCommit: alter });
    await assert.rejects(db.api[method](input), uncertain);
    assert.equal(db.held(), 0);
  }
});

test('errores de PG y validación usan códigos seguros; entradas inválidas no llegan al pool', async () => {
  for (const [method, input, step] of [['begin', beginInput, 'capacity'], ['assign', assignInput, 'assign-state'],
    ['cancel', base, 'delete']]) {
    const db = poolDouble({ fail: step });
    const error = await db.api[method](input).catch(error => error);
    assert.deepEqual({ code: error.code, message: error.message }, unavailable);
    assert.equal(error.cause, undefined);
    assert.equal(error.detail, undefined);
    assert.equal(db.held(), 0);
  }
  const db = poolDouble();
  for (const input of [{ chatId: '-10042\n' }, { chatId: ' -10042' }, { chatId: '-100' },
    { chatId: -10042 }, { chatId: '42' }, { chatId: '-1000123' }, { chatId: '-1000' }, { chatId: '-10090071992547409931234' },
    { chatId: '-9007199254740993' }, { chatId: '-10' + '0'.repeat(20) + '1' }, { attemptId: null }, { createdAt: Infinity }, { title: 5 }]) {
    await assert.rejects(db.api.assign({ ...assignInput, ...input }), aborted);
  }
  for (const bad of ['', 'no-uuid', attemptId.toUpperCase(), '{' + attemptId + '}']) {
    await assert.rejects(db.api.begin({ ...beginInput, attemptId: bad }), aborted);
    await assert.rejects(db.api.cancel({ ...base, attemptId: bad }), aborted);
  }
  for (const limit of [0, -1, '450', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(db.api.begin({ ...beginInput, limit }), aborted);
  }
  await assert.rejects(db.api.read(''), invalid);
  await assert.rejects(db.api.assign({ ...assignInput, userId: 'bad\0user' }), invalid);
  for (const operation of ['begin', 'assign', 'cancel']) {
    await assert.rejects(db.api[operation](), invalid);
    await assert.rejects(db.api[operation](null), invalid);
  }
  assert.equal(db.reads(), 0);
  assert.deepEqual(db.releases, []);
});

test('E5 §4.3: begin sin admisión no toca el pool; con la sesión revocada no llega a la capacidad ni inserta', async () => {
  for (const admission of [undefined, null]) {
    const db = poolDouble();
    await assert.rejects(db.api.begin({ ...beginInput, admission }), { code: 'IDENTITY_INPUT_INVALID' });
    assert.deepEqual(db.steps, []);
  }
  const db = poolDouble({ revoked: true });
  await assert.rejects(db.api.begin(beginInput), { code: 'SESSION_INVALID' });
  assert.ok(!db.steps.includes('capacity') && !db.steps.includes('insert-attempt'), db.steps.join());
});
