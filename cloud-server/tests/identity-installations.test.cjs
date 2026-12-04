'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { DatabaseError } = require('pg');
const {
  bindInstallation, createIdentityInstallations, unbindInstallation,
} = require('../identity-installations');

const installationId = 'install-secreta';
const userId = 'user-secreto';
const token = 'signup:token-secreto';
const key = { installationId, token };
const link = { installationId, userId };
const HIT = { rowCount: 1, rows: [] };
const MISS = { rowCount: 0, rows: [] };
const ownedBy = id => ({ rowCount: 1, rows: [{ user_id: id }] });

function sqlError(code) {
  return Object.assign(new DatabaseError(`${installationId} ${userId} ${token}`, 0, 'error'), {
    severity: 'ERROR', code, detail: `Key (installation_id)=(${installationId})`,
  });
}

// The caller sees only the stable code: no other field may carry PostgreSQL details, IDs or tokens.
const exactly = code => error => {
  assert.deepEqual({ ...error, message: error.message, cause: error.cause }, { code, message: code, cause: undefined });
  assert.ok(!/secret[ao]/.test(error.stack));
  return true;
};

// Real executor over a fake client. Each verb answers with its next planned result; the last one repeats.
function fixture(plan = {}, { binding = false } = {}) {
  const statements = [];
  let held = 0;
  const query = async (sql, values) => {
    const text = sql.text ?? sql;
    if (text.startsWith('SELECT count(*)::int AS total FROM')) return { rows: [{ total: 0 }] };
    if (binding && text.startsWith('SELECT i.user_id FROM') && !['INSERT','UPDATE'].includes(statements.at(-1)?.verb)) return { rows: [] };
    const verb = text.includes('set_config') ? 'SET' : text.split(/\s/)[0];
    statements.push({ verb, values: sql.values ?? values });
    const planned = [plan[verb] ?? MISS].flat();
    if (planned.length > 1) plan[verb] = planned.slice(1);
    if (planned[0] instanceof Error) throw planned[0];
    return { command: verb, ...planned[0] };
  };
  const pool = {
    async query(...args) {
      assert.equal(held, 0, 'no se pide otro cliente mientras se retiene uno');
      return query(...args);
    },
    async connect() {
      held++;
      return Object.assign(new EventEmitter(), { query, release() { held--; } });
    },
  };
  return {
    query,
    installations: createIdentityInstallations({ pool }),
    verbs: () => statements.map(({ verb }) => verb),
    values: verb => statements.find(entry => entry.verb === verb).values,
    get held() { return held; },
  };
}

const committed = (...work) => ['BEGIN', 'SET', ...work, 'COMMIT'];
const reverted = (...work) => ['BEGIN', 'SET', ...work, 'ROLLBACK'];

test('el vínculo exige una fila; si falta, otra lectura de la misma transacción distingue dueño de reserva', async () => {
  for (const [reservation, verb, values] of [
    [undefined, 'INSERT', [installationId, userId]],
    [token, 'UPDATE', [installationId, userId, token]],
  ]) {
    const linked = fixture({ [verb]: HIT }, { binding: true });
    assert.equal(await bindInstallation(linked.query, { ...link, token: reservation }), undefined);
    assert.deepEqual(linked.verbs(), [verb]);
    assert.deepEqual(linked.values(verb), values);
  }

  // A token never falls back to the upsert. Without an owner, its reservation is lost.
  for (const [current, code] of [
    [ownedBy('otro-secreto'), 'INSTALLATION_CONFLICT'],
    [ownedBy(null), 'INSTALLATION_RESERVATION_LOST'],
    [MISS, 'INSTALLATION_RESERVATION_LOST'],
  ]) {
    const refused = fixture({ INSERT: HIT, UPDATE: MISS, SELECT: current }, { binding: true });
    await assert.rejects(bindInstallation(refused.query, { ...link, token }), exactly(code));
    assert.deepEqual(refused.verbs(), ['UPDATE', 'SELECT']);
  }
  for (const invalid of ['', 'otro:token', 7]) {
    const rejected = fixture({ INSERT: HIT, UPDATE: HIT });
    await assert.rejects(bindInstallation(rejected.query, { ...link, token: invalid }), exactly('INSTALLATION_RESERVATION_INVALID'));
    assert.deepEqual(rejected.verbs(), []);
  }

  // A NULL owner is another reservation. No row: the owner's tombstone only became visible in the second read.
  for (const [current, code] of [
    [ownedBy('otro-secreto'), 'INSTALLATION_CONFLICT'],
    [ownedBy(null), 'INSTALLATION_CLAIM_BUSY'],
    [MISS, 'INSTALLATION_CLAIM_BUSY'],
  ]) {
    const refused = fixture({ INSERT: MISS, SELECT: current }, { binding: true });
    await assert.rejects(bindInstallation(refused.query, link), exactly(code));
    assert.deepEqual(refused.verbs(), ['INSERT', 'SELECT']);
  }
});

test('el vínculo entrega al ejecutor los errores reintentables y oculta el resto', async () => {
  for (const [thrown, code] of [
    ['40P01', '40P01'], ['40001', '40001'], ['IDENTITY_TX_TIMEOUT', 'IDENTITY_TX_TIMEOUT'],
    ['55P03', 'INSTALLATION_AUTHORITY_UNAVAILABLE'], ['23503', 'INSTALLATION_AUTHORITY_UNAVAILABLE'],
    ['54000', 'INSTALLATION_ID_INVALID'], ['22021', 'INSTALLATION_ID_INVALID'],
  ]) {
    for (const plan of [{ INSERT: sqlError(thrown) }, { INSERT: MISS, SELECT: sqlError(thrown) }]) {
      await assert.rejects(bindInstallation(fixture(plan, { binding: true }).query, link), exactly(code));
    }
    await assert.rejects(unbindInstallation(fixture({ DELETE: sqlError(thrown) }).query, link), exactly(code));
  }
});

test('desvincular es idempotente y cuesta una consulta', async () => {
  for (const [result, removed] of [[HIT, true], [MISS, false]]) {
    const db = fixture({ DELETE: result });
    assert.equal(await unbindInstallation(db.query, link), removed);
    assert.deepEqual(db.verbs(), ['DELETE']);
    assert.deepEqual(db.values('DELETE'), [installationId, userId]);
  }
});

test('reserve clasifica en la misma transacción: reservada, propia, de otro usuario u ocupada', async () => {
  const free = fixture({ INSERT: HIT, UPDATE: HIT });
  assert.equal(await free.installations.reserve({ ...key, userId }), 'reserved');
  // El plazo empieza al tener la fila, no antes de una posible espera.
  assert.deepEqual(free.verbs(), committed('INSERT', 'UPDATE'));
  assert.deepEqual(free.values('UPDATE'), [installationId, 5 * 60 * 1000, token]);
  const vanished = fixture({ INSERT: HIT, UPDATE: MISS });
  await assert.rejects(vanished.installations.reserve(key), exactly('INSTALLATION_RESERVATION_LOST'));
  assert.deepEqual(vanished.verbs(), reverted('INSERT', 'UPDATE'));
  assert.deepEqual(free.values('INSERT'), [installationId, 5 * 60 * 1000, token]);

  for (const [current, expectedUser, outcome] of [
    [ownedBy(userId), userId, 'owned'],
    [ownedBy('otro-secreto'), userId, 'conflict'],
    [ownedBy('otro-secreto'), undefined, 'conflict'],
    [ownedBy(null), userId, 'busy'],
    [ownedBy(null), null, 'busy'],
    [ownedBy(null), undefined, 'busy'],
    [MISS, userId, 'busy'],
  ]) {
    const db = fixture({ INSERT: MISS, SELECT: current });
    assert.equal(await db.installations.reserve({ ...key, userId: expectedUser }), outcome);
    assert.deepEqual(db.verbs(), committed('INSERT', 'SELECT'));
    assert.equal(db.held, 0);
  }
});

test('renew pierde la reserva con cero filas y revierte; release informa si la liberó', async () => {
  const renewed = fixture({ SELECT: HIT, UPDATE: HIT });
  assert.equal(await renewed.installations.renew({ ...key, ttlMs: 1234 }), undefined);
  assert.deepEqual(renewed.verbs(), committed('SELECT', 'UPDATE'));
  assert.deepEqual(renewed.values('SELECT'), [installationId]);
  assert.deepEqual(renewed.values('UPDATE'), [installationId, 1234, token]);

  // Si el usuario ya es el dueño, no hay reserva que renovar. Otro dueño, o ninguno, significa que se perdió.
  for (const [current, expected] of [[ownedBy(userId), undefined], [ownedBy('otro-secreto'), 'lost'], [MISS, 'lost']]) {
    const db = fixture({ SELECT: [HIT, current], UPDATE: MISS });
    const renewal = db.installations.renew({ ...key, userId });
    if (expected) await assert.rejects(renewal, exactly('INSTALLATION_RESERVATION_LOST'));
    else await assert.doesNotReject(renewal);
    assert.deepEqual(db.verbs(), (expected ? reverted : committed)('SELECT', 'UPDATE', 'SELECT'));
  }

  // Sin una fila bloqueada no se intenta renovar, aunque otra aparezca justo después.
  const absent = fixture({ SELECT: MISS, UPDATE: HIT });
  await assert.rejects(absent.installations.renew(key), exactly('INSTALLATION_RESERVATION_LOST'));
  assert.deepEqual(absent.verbs(), reverted('SELECT'));
  const lost = fixture({ SELECT: HIT, UPDATE: MISS });
  await assert.rejects(lost.installations.renew(key), exactly('INSTALLATION_RESERVATION_LOST'));
  assert.deepEqual(lost.verbs(), reverted('SELECT', 'UPDATE'));
  assert.equal(lost.held, 0);

  for (const [result, released] of [[HIT, true], [MISS, false]]) {
    const db = fixture({ DELETE: result });
    assert.equal(await db.installations.release(key), released);
    assert.deepEqual(db.verbs(), committed('DELETE'));
    assert.deepEqual(db.values('DELETE'), [installationId, token]);
  }
});

const commands = [
  ['INSERT', installations => installations.reserve(key)],
  ['UPDATE', installations => installations.renew(key)],
  ['DELETE', installations => installations.release(key)],
];
// Sentencias de cada operación hasta la indicada (`until`) y completas (`steps`).
const until = { INSERT: ['INSERT'], UPDATE: ['SELECT', 'UPDATE'], DELETE: ['DELETE'] };
const steps = { ...until, INSERT: ['INSERT', 'UPDATE'] };

test('un COMMIT incierto de la reserva es indeterminado, sin testigo ni repetición', async () => {
  for (const [verb, run] of commands) {
    const db = fixture({ SELECT: HIT, UPDATE: HIT, [verb]: HIT, COMMIT: Object.assign(new Error(installationId), { code: 'ECONNRESET' }) });
    await assert.rejects(run(db.installations), exactly('IDENTITY_COMMIT_INDETERMINATE'));
    assert.deepEqual(db.verbs(), committed(...steps[verb]));
    assert.equal(db.held, 0);
  }
});

test('un fallo de PG en la reserva tiene código estable; solo se reintenta un rechazo transitorio antes de COMMIT', async () => {
  for (const [verb, run] of commands) {
    for (const [thrown, code] of [
      ['55P03', 'INSTALLATION_AUTHORITY_UNAVAILABLE'],
      ['54000', 'INSTALLATION_ID_INVALID'], ['22021', 'INSTALLATION_ID_INVALID'],
    ]) {
      const db = fixture({ SELECT: HIT, UPDATE: HIT, [verb]: sqlError(thrown) });
      await assert.rejects(run(db.installations), exactly(code));
      assert.deepEqual(db.verbs(), reverted(...until[verb]));
      assert.equal(db.held, 0);
    }
    const transient = fixture({ SELECT: HIT, UPDATE: HIT, [verb]: [sqlError('40P01'), HIT] });
    await run(transient.installations);
    assert.deepEqual(transient.verbs(), [...reverted(...until[verb]), ...committed(...steps[verb])]);

    const exhausted = fixture({ SELECT: HIT, UPDATE: HIT, [verb]: sqlError('40001') });
    await assert.rejects(run(exhausted.installations), exactly('INSTALLATION_AUTHORITY_UNAVAILABLE'));
    assert.deepEqual(exhausted.verbs(), [1, 2, 3].flatMap(() => reverted(...until[verb])));
  }
  // The classification runs on the reservation's transaction, so a transient failure there repeats both.
  const db = fixture({ INSERT: MISS, SELECT: [sqlError('40001'), ownedBy(userId)] });
  assert.equal(await db.installations.reserve({ ...key, userId }), 'owned');
  assert.deepEqual(db.verbs(), [...reverted('INSERT', 'SELECT'), ...committed('INSERT', 'SELECT')]);
});

test('sin conexión, la reserva falla con un código estable', async () => {
  const installations = createIdentityInstallations({ pool: {
    async connect() { throw new Error(`${installationId} ${token}`); },
  } });
  for (const [, run] of commands) await assert.rejects(run(installations), exactly('IDENTITY_TX_UNAVAILABLE'));
});

test('owner cuesta una consulta; un error de PG nunca equivale a «sin dueño»', async () => {
  for (const [result, expected] of [[MISS, null], [ownedBy(null), null], [ownedBy(userId), userId]]) {
    const db = fixture({ SELECT: result });
    assert.equal(await db.installations.owner(installationId), expected);
    assert.deepEqual(db.verbs(), ['SELECT']);
    assert.deepEqual(db.values('SELECT'), [installationId]);
  }
  for (const [thrown, code] of [
    ['57P01', 'INSTALLATION_AUTHORITY_UNAVAILABLE'], ['22021', 'INSTALLATION_ID_INVALID'],
  ]) {
    await assert.rejects(fixture({ SELECT: sqlError(thrown) }).installations.owner(installationId), exactly(code));
  }
});

test('list cuesta una consulta y un error de PG no equivale a una lista vacía', async () => {
  const db = fixture({ SELECT: { rows: [{ installation_id: 'a' }, { installation_id: 'b' }] } });
  assert.deepEqual(await db.installations.list(userId), ['a', 'b']);
  assert.deepEqual(db.verbs(), ['SELECT']);
  assert.deepEqual(db.values('SELECT'), [userId]);
  await assert.rejects(fixture({ SELECT: sqlError('57P01') }).installations.list(userId),
    exactly('INSTALLATION_AUTHORITY_UNAVAILABLE'));
});

test('un ID, token o plazo no válido se rechaza sin consultar PG; un vínculo nuevo tiene límite de longitud', async () => {
  const db = fixture();
  const { installations } = db;
  for (const invalid of [undefined, null, 7, {}, '', ' ', ` ${installationId}`, `${installationId}\n`]) {
    for (const run of [
      () => bindInstallation(db.query, { ...link, installationId: invalid }),
      () => unbindInstallation(db.query, { ...link, installationId: invalid }),
      () => installations.owner(invalid),
      () => installations.reserve({ ...key, installationId: invalid }),
      () => installations.renew({ ...key, installationId: invalid }),
      () => installations.release({ ...key, installationId: invalid }),
    ]) await assert.rejects(run(), exactly('INSTALLATION_ID_INVALID'));
  }
  for (const invalid of [undefined, null, '', 'signup:', 'oauth: ', 'login:1', ' signup:1']) {
    for (const command of ['reserve', 'renew', 'release']) {
      await assert.rejects(installations[command]({ ...key, token: invalid }), exactly('INSTALLATION_RESERVATION_INVALID'));
    }
  }
  for (const ttlMs of [null, 0, -1, 1.5, NaN, Infinity, '1000']) {
    for (const command of ['reserve', 'renew']) {
      await assert.rejects(installations[command]({ ...key, ttlMs }), exactly('INSTALLATION_RESERVATION_INVALID'));
    }
  }
  assert.deepEqual(db.verbs(), []);

  const long = fixture({ INSERT: HIT, UPDATE: HIT });
  const longId = 'x'.repeat(10_000);
  await assert.rejects(long.installations.reserve({ installationId: longId, token: 'oauth:flow' }), exactly('INSTALLATION_ID_INVALID'));
});
