'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { pgText, pgJson } = require('../identity-input');
const { isStorableText, isStorableIdentity } = require('../postgres-storable');
const { createSaveSlots, enterSignIn } = require('../save-slots');
const { createPoolReservations } = require('../pool-reservations');

test('P2-A y el puente admiten los mismos caracteres en texto, claves y perfiles', () => {
  const opts = { field: 'fixture', max: 32 };
  for (const value of ['valid 😀', 'ñ', 'x\0y', 'x\ud800', '\udc00y']) {
    const accepts = value === 'valid 😀' || value === 'ñ';
    const checks = [() => pgText(value, opts), () => pgJson({ [value]: [value] }, opts)];
    assert.equal(isStorableText(value), accepts);
    assert.equal(isStorableIdentity({ id: 'ok', name: value }), accepts);
    for (const check of checks) {
      if (accepts) assert.doesNotThrow(check);
      else assert.throws(check, { code: 'IDENTITY_INPUT_INVALID' });
    }
  }
});

test('S2 retiene cuatro turnos de entrada hasta el flush, con cupo independiente por cuenta', async () => {
  const flush = Promise.withResolvers();
  const slots = createSaveSlots({ flush: () => flush.promise });
  const [login] = slots.handlersFor('/auth/login', [req => enterSignIn(req, req.id)]);
  const send = id => login({ id }, new EventEmitter());
  assert.deepEqual(await Promise.all(Array.from({ length: 4 }, () => send('first'))), [true, true, true, true]);
  assert.equal(await send('first'), false);
  assert.equal(await send('second'), true);
  flush.resolve();
  await flush.promise;
  assert.equal(await send('first'), true);
});

test('N3 devuelve las reservas una sola vez y limita a dos operaciones por cuenta', () => {
  const reservations = createPoolReservations({ max: 10 });
  // Cuatro clientes quedan siempre fuera (turno de identidad, altas nuevas y dos más), como en main.
  assert.equal(reservations.capacity, 6);
  const fill = ['a', 'a', 'b', 'b', 'c', 'c'].map(owner => reservations.reserve(owner));
  assert.ok(fill.every(Boolean));
  assert.equal(reservations.reserve('d'), null, 'el séptimo no entra');
  for (const release of fill) release();
  const first = reservations.reserve('same');
  const second = reservations.reserve('same');
  assert.equal(reservations.reserve('same'), null);
  first();
  first();
  assert.equal(reservations.used(), 1);
  const other = reservations.reserve('other');
  assert.equal(reservations.used(), 2);
  second();
  other();
  assert.equal(reservations.used(), 0);
});
