'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { sha256String } = require('../auth-helpers');
const { createIdentitySessions } = require('../identity-sessions');
const { createPostgresSessionPort } = require('../identity-store');
const { createSessionAuthority } = require('../session-authority');
const { createSessionPoolDouble } = require('./helpers/session-fixtures.cjs');

const userId = 'unit-user';
const sessionHash = sha256String('old');
const commandId = 'a268b29a-3020-4acb-ae98-ac9736d79f1c';
const UNAVAILABLE = { code: 'SESSION_AUTHORITY_UNAVAILABLE' };
const INVALID = { code: 'SESSION_INVALID' };
const INDETERMINATE = { code: 'IDENTITY_COMMIT_INDETERMINATE' };

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { open, wait };
}

test('el puerto espera flush sin cliente, revalida el override y entrega el token tras COMMIT', async () => {
  const legacy = gate();
  const committing = gate();
  const commit = gate();
  const events = [];
  let insertedHash;
  const client = Object.assign(new EventEmitter(), {
    async query(sql) {
      const { text = sql, values } = sql;
      if (text.startsWith('SELECT 1 FROM users')) assert.deepEqual(values, [userId]);
      if (text.startsWith('INSERT INTO auth_sessions')) [insertedHash] = values;
      if (text === 'COMMIT') {
        committing.open();
        await commit.wait;
      }
      return { command: text.split(' ')[0], rowCount: 1 };
    },
    release() { events.push('release'); },
  });
  const port = createPostgresSessionPort({
    pool: { async connect() { events.push('connect'); return client; } },
    flush: () => legacy.wait,
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let delivered;
  const pending = port.issue({
    userId,
    isPasswordOverrideCurrent() { events.push('override'); return true; },
  }).then(token => { delivered = token; return token; });
  try {
    await tick();
    assert.deepEqual(events, []);
    legacy.open();
    await Promise.race([committing.wait, pending.then(() => assert.fail('entregó antes de COMMIT'))]);
    await tick();
    assert.deepEqual(events, ['override', 'connect', 'override']);
    assert.equal(delivered, undefined);
  } finally {
    legacy.open();
    commit.open();
    await pending;
  }
  assert.equal(sha256String(delivered), insertedHash);
  assert.deepEqual(events, ['override', 'connect', 'override', 'release', 'override']);
});

test('un reset que cambia el override durante el COMMIT revoca la sesión recién emitida y no entrega el token', async () => {
  for (const revokeFails of [false, true]) {
    const statements = [];
    let current = true;
    const client = Object.assign(new EventEmitter(), {
      async query(sql) {
        const { text = sql, values } = sql;
        statements.push({ text, values });
        // El reset instala el override y borra sesiones antes de que este COMMIT sea visible.
        if (text === 'COMMIT') current = false;
        if (revokeFails && text.startsWith('DELETE FROM auth_sessions')) throw new Error('pg down');
        return { command: text.split(' ')[0], rowCount: 1 };
      },
      release() {},
    });
    const port = createPostgresSessionPort({ pool: { async connect() { return client; } }, flush: async () => {} });
    let delivered;
    await assert.rejects(port.issue({ userId, isPasswordOverrideCurrent: () => current }).then(token => { delivered = token; }),
      revokeFails ? { code: 'IDENTITY_TX_ABORTED' } : INVALID);
    assert.equal(delivered, undefined);
    const inserted = statements.find(({ text }) => text.startsWith('INSERT INTO auth_sessions')).values[0];
    const removed = statements.find(({ text }) => text.startsWith('DELETE FROM auth_sessions')).values;
    assert.deepEqual(removed, [userId, inserted]);
  }
});

test('el puerto nunca pide cliente cuando falla el flush o el override ya no es vigente', async () => {
  for (const flushFails of [true, false]) {
    let overrideChecks = 0;
    let acquisitions = 0;
    const port = createPostgresSessionPort({
      pool: { async connect() { acquisitions++; throw new Error('préstamo inesperado'); } },
      async flush() { if (flushFails) throw new Error('detalle interno de persistencia'); },
    });
    const { code } = flushFails ? UNAVAILABLE : INVALID;
    await assert.rejects(port.issue({
      userId,
      isPasswordOverrideCurrent() { overrideChecks++; return false; },
    }), { code, message: code });
    assert.equal(acquisitions, 0);
    assert.equal(overrideChecks, flushFails ? 0 : 1);
  }
});

test('el puerto conserva la credencial verificada para el cotejo bajo el bloqueo de usuario', async () => {
  const credential = { hash: 'verified', salt: 'salt', algorithm: 'scrypt' };
  let checked;
  let inserted = false;
  const client = Object.assign(new EventEmitter(), {
    async query(sql) {
      const { text = sql, values } = sql;
      if (text.startsWith('SELECT 1 FROM users')) {
        checked = values;
        return { rowCount: values.length === 1 ? 1 : 0 };
      }
      if (text.startsWith('INSERT INTO auth_sessions')) inserted = true;
      return { command: text.split(' ')[0], rowCount: 1 };
    },
    release() {},
  });
  const port = createPostgresSessionPort({ pool: { async connect() { return client; } }, flush: async () => {} });
  await assert.rejects(port.issue({ userId, credential }), INVALID);
  assert.deepEqual(checked, [userId, credential.hash, credential.salt, credential.algorithm]);
  assert.equal(inserted, false);
});

// Puerto de PostgreSQL real sobre el doble del pool. El ejecutor, el testigo y los errores son los de producción.
function installationFixture() {
  const pool = createSessionPoolDouble();
  const port = createPostgresSessionPort({ pool, flush: async () => {} });
  const sql = () => pool.statements.filter(text => !/^(?:BEGIN|SELECT set_config|COMMIT|ROLLBACK)/.test(text))
    .map(text => /(?:FROM|INTO|UPDATE)\s+(\w+)/.exec(text).slice(1)[0]);
  return { pool, port, sql };
}
const installationId = 'install-unit';
const installation = { installationId };
const lost = async () => { throw new Error('se perdió el acuse'); };

test('issue vincula y emite en un solo COMMIT: usuario, instalación y sesión, en ese orden', async () => {
  const { pool, port, sql } = installationFixture();
  const token = await port.issue({ userId, installation });
  assert.deepEqual(sql(), ['users', 'users', 'account_installations', 'account_installations', 'account_installations', 'auth_sessions', 'auth_sessions', 'users']);
  assert.equal(pool.statements.filter(text => text === 'COMMIT').length, 1);
  assert.equal(pool.acquired, 1);
  assert.equal(pool.rows.get(sha256String(token)).installation_id, installationId);
  assert.equal(pool.installations.get(installationId).user_id, userId);

  // Quien pierde no deja vínculo ni sesión.
  await assert.rejects(port.issue({ userId: 'other', installation }), { code: 'INSTALLATION_CONFLICT' });
  pool.installations.set('reserved', { reserved_by: 'signup:1', reserved_until: Date.now() + 60_000 });
  await assert.rejects(port.issue({ userId, installation: { installationId: 'reserved' } }), { code: 'INSTALLATION_CLAIM_BUSY' });
  assert.equal(pool.rows.size, 1);
  assert.equal(pool.installations.get('reserved').user_id, undefined);
  assert.equal(pool.installations.get(installationId).user_id, userId);

  // Si falla la emisión, tampoco queda el vínculo.
  pool.before.sessionCommit = lost;
  await assert.rejects(port.issue({ userId, installation: { installationId: 'failed' } }), INDETERMINATE);
  assert.equal(pool.installations.has('failed'), false);
  assert.equal(pool.rows.size, 1);
  assert.equal(pool.borrowed, 0);
});

test('si el override cambia antes del COMMIT, la emisión no deja sesión ni vínculo', async () => {
  const { pool, port } = installationFixture();
  let checks = 0;
  await assert.rejects(port.issue({ userId, installation, isPasswordOverrideCurrent: () => ++checks < 2 }), INVALID);
  assert.equal(pool.rows.size, 0);
  assert.equal(pool.installations.size, 0);
  assert.equal(pool.statements.includes('COMMIT'), false);
});

test('con el acuse perdido, el testigo exige el ID del comando, la sesión vigente y el vínculo', async () => {
  for (const [undo, confirmed] of [
    [() => {}, true],
    [pool => pool.rows.clear(), false],
    [pool => pool.installations.set(installationId, { user_id: 'other', linked_at: new Date() }), false],
    [pool => pool.installations.clear(), false],
    [pool => { [...pool.rows.values()][0].installation_id = null; }, false],
  ]) {
    for (const command of ['issue', 'link']) {
      const { pool, port } = installationFixture();
      const existing = command === 'link' ? sha256String(await port.issue({ userId })) : null;
      pool.after.commit = async () => {
        delete pool.after.commit;
        undo(pool);
        await lost();
      };
      const run = command === 'issue'
        ? port.issue({ userId, installation })
        : port.installations.link({ userId, sessionHash: existing, installation });
      if (confirmed) await run;
      else await assert.rejects(run, INDETERMINATE);
      assert.equal(pool.borrowed, 0);
    }
  }
  // El vínculo del alta no tiene sesión: el testigo exige el dueño.
  for (const [undo, confirmed] of [[() => {}, true], [pool => pool.installations.clear(), false]]) {
    const { pool, port } = installationFixture();
    const reservation = { installationId, token: 'signup:1' };
    assert.equal(await port.installations.reserve({ ...reservation, userId }), 'reserved');
    pool.after.commit = async () => {
      delete pool.after.commit;
      undo(pool);
      await lost();
    };
    const run = port.installations.linkNewAccount({ userId, installation: reservation });
    if (confirmed) await run;
    else await assert.rejects(run, INDETERMINATE);
  }
});

test('link revalida la sesión en la misma transacción; una sesión revocada no vincula', async () => {
  const { pool, port, sql } = installationFixture();
  const hash = sha256String(await port.issue({ userId }));
  pool.statements.length = 0;
  await port.installations.link({ userId, sessionHash: hash, installation });
  assert.deepEqual(sql(), ['users', 'users', 'account_installations', 'account_installations', 'account_installations', 'auth_sessions', 'users']);
  assert.equal(pool.rows.get(hash).installation_id, installationId);

  pool.installations.clear();
  for (const input of [{ userId, sessionHash: 'revoked' }, { userId: 'other', sessionHash: hash }]) {
    await assert.rejects(port.installations.link({ ...input, installation }), INVALID);
    assert.equal(pool.installations.size, 0);
  }
  // Un dueño distinto tampoco cambia la instalación de la sesión.
  pool.installations.set('foreign', { user_id: 'other', linked_at: new Date() });
  await assert.rejects(port.installations.link({ userId, sessionHash: hash, installation: { installationId: 'foreign' } }),
    { code: 'INSTALLATION_CONFLICT' });
  assert.equal(pool.rows.get(hash).installation_id, installationId);
  assert.equal(pool.installations.get('foreign').user_id, 'other');
});

test('el alta solo vincula con su reserva o con su propio vínculo', async () => {
  const { pool, port } = installationFixture();
  const reservation = { installationId, token: 'signup:1' };
  for (const token of [undefined, null, '']) {
    await assert.rejects(port.installations.linkNewAccount({ userId, installation: { installationId, token } }),
      { code: 'SESSION_AUTHORITY_UNAVAILABLE' });
  }
  await assert.rejects(port.installations.linkNewAccount({ userId, installation: reservation }),
    { code: 'INSTALLATION_RESERVATION_LOST' });
  assert.equal(pool.installations.size, 0);
  await port.installations.reserve(reservation);
  await port.installations.linkNewAccount({ userId, installation: reservation });
  await port.installations.linkNewAccount({ userId, installation: reservation });
  assert.equal(pool.installations.get(installationId).user_id, userId);
});

test('disconnect exige que la sesión siga viva y en esa instalación, y solo desvincula lo propio', async () => {
  const { pool, port, sql } = installationFixture();
  const hash = sha256String(await port.issue({ userId, installation }));
  await assert.rejects(port.installations.unlink({ userId, sessionHash: 'revoked', installationId }), INVALID);
  assert.equal(pool.installations.get(installationId).user_id, userId);

  // Otra petición movió la sesión. Otra sesión de la cuenta puede seguir en la instalación anterior.
  await port.installations.link({ userId, sessionHash: hash, installation: { installationId: 'moved' } });
  pool.statements.length = 0;
  await assert.rejects(port.installations.unlink({ userId, sessionHash: hash, installationId }), { code: 'INSTALLATION_NOT_AUTHORIZED' });
  assert.deepEqual(sql(), ['users', 'users', 'account_installations', 'auth_sessions'], 'usuario, instalación y sesión');
  assert.deepEqual([installationId, 'moved'].map(id => pool.installations.get(id)?.user_id), [userId, userId]);
  assert.equal(await port.installations.unlink({ userId, sessionHash: hash, installationId: 'moved' }), true);
  assert.equal(pool.installations.has('moved'), false);
  assert.equal(pool.rows.get(hash).installation_id, 'moved', 'la sesión conserva su instalación');

  pool.installations.set('moved', { user_id: 'other', linked_at: new Date() });
  assert.equal(await port.installations.unlink({ userId, sessionHash: hash, installationId: 'moved' }), false);
  assert.equal(pool.installations.get('moved')?.user_id, 'other');
});

test('logout cierra la sesión, sus capacidades y el vínculo en un COMMIT; si falla o se repite, no desvincula', async () => {
  const { pool, port, sql } = installationFixture();
  const sessionHash1 = sha256String(await port.issue({ userId, installation }));
  pool.before.sessionCommit = lost;
  await assert.rejects(port.revoke({ userId, sessionHash: sessionHash1, installationId }), INDETERMINATE);
  delete pool.before.sessionCommit;
  assert.equal(pool.rows.has(sessionHash1), true);
  assert.equal(pool.installations.get(installationId).user_id, userId);

  pool.statements.length = 0;
  assert.equal(await port.revoke({ userId, sessionHash: sessionHash1, installationId }), 1);
  assert.deepEqual(sql(), ['users', 'users', 'account_installations', 'auth_sessions', 'account_installations', 'direct_capabilities', 'users']);
  assert.equal(pool.statements.filter(text => text === 'COMMIT').length, 1);
  assert.equal(pool.installations.has(installationId), false);

  // El segundo logout de la misma sesión llega después de volver a entrar.
  const next = sha256String(await port.issue({ userId, installation }));
  assert.equal(await port.revoke({ userId, sessionHash: sessionHash1, installationId }), 0);
  assert.equal(pool.installations.get(installationId)?.user_id, userId);
  // Otro usuario ya es el dueño: se cierra la sesión y se conserva su vínculo.
  pool.installations.set(installationId, { user_id: 'other', linked_at: new Date() });
  assert.equal(await port.revoke({ userId, sessionHash: next, installationId }), 1);
  assert.equal(pool.installations.get(installationId).user_id, 'other');

  // La sesión se movió después de leerla: se cierra igual y conserva ambos vínculos.
  const moved = sha256String(await port.issue({ userId, installation: { installationId: 'before' } }));
  await port.installations.link({ userId, sessionHash: moved, installation: { installationId: 'after' } });
  assert.equal(await port.revoke({ userId, sessionHash: moved, installationId: 'before' }), 1);
  assert.equal(pool.rows.has(moved), false);
  assert.deepEqual(['before', 'after'].map(id => pool.installations.get(id)?.user_id), [userId, userId]);
  // Una sesión sin instalación (tras un alta) usa la que pide.
  const unbound = sha256String(await port.issue({ userId }));
  assert.equal(await port.revoke({ userId, sessionHash: unbound, installationId: 'after' }), 1);
  assert.equal(pool.installations.has('after'), false);
});

test('los comandos de vínculo esperan flush sin cliente; revoke no depende de él', async () => {
  const pool = createSessionPoolDouble();
  let fail = false;
  const port = createPostgresSessionPort({ pool, flush: async () => {
    assert.equal(pool.borrowed, 0);
    if (fail) throw new Error('detalle interno de persistencia');
  } });
  const hash = sha256String(await port.issue({ userId, installation }));
  fail = true;
  const acquired = pool.acquired;
  const reservation = { installationId: 'new', token: 'signup:1' };
  for (const run of [
    () => port.installations.link({ userId, sessionHash: hash, installation }),
    () => port.installations.unlink({ userId, sessionHash: hash, installationId }),
    () => port.installations.linkNewAccount({ userId, installation: reservation }),
  ]) await assert.rejects(run, UNAVAILABLE);
  assert.equal(pool.acquired, acquired);
  assert.equal(await port.revoke({ userId, sessionHash: hash, installationId }), 1);
});

test('la autoridad distingue conflicto, ocupada e ID no válido; todo lo demás es indisponibilidad', async () => {
  for (const [thrown, code] of [
    ['INSTALLATION_CONFLICT', 'INSTALLATION_CONFLICT'],
    ['INSTALLATION_CLAIM_BUSY', 'INSTALLATION_CLAIM_BUSY'],
    ['INSTALLATION_RESERVATION_LOST', 'INSTALLATION_CLAIM_BUSY'],
    ['INSTALLATION_ID_INVALID', 'INSTALLATION_ID_INVALID'],
    ['INSTALLATION_NOT_AUTHORIZED', 'INSTALLATION_NOT_AUTHORIZED'],
    ['SESSION_INVALID', 'SESSION_INVALID'],
    ...['INSTALLATION_AUTHORITY_UNAVAILABLE', 'INSTALLATION_RESERVATION_INVALID', 'IDENTITY_COMMIT_INDETERMINATE',
      'IDENTITY_TX_TIMEOUT', 'ECONNREFUSED', undefined].map(other => [other, 'SESSION_AUTHORITY_UNAVAILABLE']),
  ]) {
    const reject = async () => { throw Object.assign(new Error('detalle interno'), { code: thrown }); };
    const authority = createSessionAuthority({ issue: reject, installations: { owner: reject, link: reject } });
    for (const run of [() => authority.issue({}), () => authority.installations.owner('x'), () => authority.installations.link({})]) {
      await assert.rejects(run, { code, message: code });
    }
  }
  // Un puerto incompleto tampoco significa «sin dueño».
  await assert.rejects(createSessionAuthority({}).installations.owner('x'), UNAVAILABLE);
});

function fixture({ count = 1, missing, confirm = async () => {}, witnessCheck, credential } = {}) {
  const observed = { calls: 0, sessions: count, capabilities: count };
  let issuedHash;
  const tx = {
    commandId,
    async query(sql, values) {
      observed.calls++;
      // Dispatch the fake database operations and apply their effects.
      if (sql.startsWith('SELECT id FROM users')) return { rowCount: missing === 'user' ? 0 : 1 };
      if (sql.startsWith('SELECT identity_command_id')) return { rows: [{ identity_command_id: commandId }] };
      if (sql.startsWith('SELECT 1 FROM users')) {
        const supplied = values.slice(1);
        const mismatch = credential && supplied.length > 0 && supplied.some((item, i) => item !== credential[i]);
        return { rowCount: missing === 'tombstone' || mismatch ? 0 : 1 };
      }
      if (sql.startsWith('WITH old AS (')) return { rowCount: 0 };
      if (sql.startsWith('INSERT INTO auth_sessions')) {
        if (missing === 'insert') return { rowCount: 0 };
        [issuedHash] = values;
        observed.sessions++;
      } else if (sql.startsWith('UPDATE auth_sessions')) {
        if (missing === 'rotation') return { rowCount: 0 };
        issuedHash = values[2];
      } else if (sql.startsWith('DELETE FROM auth_sessions')) {
        const removed = sql.includes('IS DISTINCT FROM') ? observed.sessions : Math.min(1, observed.sessions);
        observed.sessions -= removed;
        return { rowCount: removed };
      } else if (sql.startsWith('UPDATE direct_capabilities')) {
        observed.capabilities = sql.includes('IS DISTINCT FROM') ? 0 : Math.max(0, observed.capabilities - 1);
      } else if (sql.startsWith('UPDATE users SET identity_command_id')) {
        observed.stamped = values[1];
        if (missing === 'stamp') return { rowCount: 0 };
      } else if (sql.includes('FROM auth_sessions AS s')) {
        return { rowCount: witnessCheck && values[0] === issuedHash ? 1 : 0 };
      } else {
        assert.fail('Operación inesperada en el doble de PostgreSQL');
      }
      return { rowCount: 1 };
    },
  };
  const sessions = createIdentitySessions({ transactions: {
    async run(work, { witness }) {
      const result = await work(tx);
      await confirm();
      if (witnessCheck !== undefined && (!await witness.lock(tx) || await witness.read(tx) !== commandId)) {
        throw Object.assign(new Error('fallo del testigo'), INDETERMINATE);
      }
      return result;
    },
  } });
  return { sessions, observed, tx, issued: () => issuedHash };
}

test('resolve diferencia ausencia de fallo de PG; list y resolve cuestan una consulta cada uno', async () => {
  let calls = 0;
  let result = { rows: [] };
  const dbError = new Error(`detalle interno ${sessionHash}`);
  const pool = { async query() {
    calls++;
    if (result === dbError) throw result;
    return result;
  } };
  const sessions = createIdentitySessions({ pool });
  assert.equal(await sessions.resolve(sessionHash), null);
  assert.equal(calls, 1);
  const row = { user_id: userId, expires_at: new Date(), username: 'unit', username_source: 'beatgaler',
    email: 'unit@example.test' };
  result = { rows: [row] };
  assert.deepEqual(await sessions.resolve(sessionHash), row);
  assert.equal(calls, 2);
  const listed = { session_key_hash: sessionHash, created_at: new Date(), expires_at: row.expires_at };
  result = { rows: [listed] };
  assert.deepEqual(await sessions.list(userId), [listed]);
  assert.equal(calls, 3);
  result = dbError;
  for (const read of [() => sessions.resolve(sessionHash), () => sessions.list(userId)]) {
    await assert.rejects(read, error => {
      assert.deepEqual({ code: error.code }, UNAVAILABLE);
      assert.equal(error.message, UNAVAILABLE.code);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.equal(calls, 5);
});

test('issue espera confirmación y devuelve el formato legado correspondiente a la fila insertada', async () => {
  const entered = gate();
  const commit = gate();
  const { sessions, observed, issued } = fixture({ confirm: () => { entered.open(); return commit.wait; } });
  let delivered = false;
  const pending = sessions.issue({ userId }).then(token => { delivered = true; return token; });
  try {
    await entered.wait;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(delivered, false);
    assert.equal(observed.stamped, commandId);
  } finally {
    commit.open();
  }
  const token = await pending;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(sha256String(token) === issued(), 'el token corresponde al hash persistido');
  assert.equal(observed.calls, 5);
});

test('issue y rotate rechazan un resultado indeterminado sin exponer datos de PostgreSQL', async () => {
  const confirm = async () => { throw Object.assign(new Error(sessionHash), INDETERMINATE); };
  const { sessions } = fixture({ confirm });
  for (const write of [() => sessions.issue({ userId }), () => sessions.rotate({ userId, sessionHash })]) {
    await assert.rejects(write, error => {
      assert.equal(error.code, INDETERMINATE.code);
      assert.equal(error.message, INDETERMINATE.code);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('el testigo con ID coincidente solo confirma credenciales cuya sesión sigue vigente', async () => {
  for (const witnessCheck of [true, false]) {
    const { sessions } = fixture({ witnessCheck });
    const result = sessions.issue({ userId });
    if (witnessCheck) assert.match(await result, /^[A-Za-z0-9_-]{43}$/);
    else await assert.rejects(result, INDETERMINATE);
  }
});

test('issue y rotate fallan con cero filas en los puntos obligatorios', async () => {
  for (const missing of ['user', 'tombstone', 'insert', 'stamp']) {
    const { sessions } = fixture({ missing });
    await assert.rejects(sessions.issue({ userId }), {
      code: ['insert', 'stamp'].includes(missing) ? 'IDENTITY_TX_ABORTED' : INVALID.code,
    });
  }
  const { sessions, observed } = fixture({ missing: 'rotation' });
  await assert.rejects(sessions.rotate({ userId, sessionHash }), INVALID);
  assert.equal(observed.capabilities, 1);
  assert.equal(observed.stamped, undefined);
});

test('el emisor rechaza el resultado negativo de la revalidación de credencial', async () => {
  const credential = { hash: 'verified', salt: 'salt', algorithm: 'scrypt' };
  const { sessions, observed } = fixture({ credential: ['current', 'salt', 'scrypt'] });
  await assert.rejects(sessions.issue({ userId, credential }), INVALID);
  assert.equal(observed.stamped, undefined);
  assert.equal(observed.calls, 2);
});

test('revocaciones afectan capacidades, son idempotentes y mantienen el coste para cualquier cantidad de sesiones', async () => {
  for (const count of [1, 200]) {
    for (const [revoke, removed] of [
      [sessions => sessions.revoke({ userId, sessionHash }), 1],
      [sessions => sessions.revokeAll({ userId }), count],
    ]) {
      const { sessions, observed } = fixture({ count });
      assert.equal(await revoke(sessions), removed);
      assert.equal(observed.sessions, count - removed);
      assert.equal(observed.capabilities, count - removed);
      assert.equal(observed.calls, 5);
    }
  }
  for (const options of [{ count: 0 }, { missing: 'user', count: 0 }]) {
    const { sessions } = fixture(options);
    assert.equal(await sessions.revoke({ userId, sessionHash }), 0);
    assert.equal(await sessions.revokeAll({ userId }), 0);
  }
});

test('rotate revoca capacidades y permite trabajo adicional con la consulta de la misma transacción', async () => {
  const { sessions, observed, tx, issued } = fixture();
  let extra = false;
  const token = await sessions.rotate({ userId, sessionHash, write: async query => {
    assert.equal(query, tx.query);
    extra = true;
  } });
  assert.equal(extra, true);
  assert.equal(observed.capabilities, 0);
  assert.equal(observed.calls, 5);
  assert.ok(sha256String(token) === issued(), 'el token corresponde al hash de reemplazo');
});
