'use strict';

// El último intento usa el tiempo que queda, que pueden ser milisegundos. Si ya se vio el lock ocupado y ese intento
// agota el plazo, la causa es el otro Cloud, no PostgreSQL.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const pg = require('pg');

let answers;
let clients;
pg.Client = class FakeClient extends EventEmitter {
  constructor(options) { super(); this.ended = false; this.options = options; clients.push(this); }
  async connect() {}
  async query() {
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return { rows: [{ locked: answer }] };
  }
  async end() { this.ended = true; }
  unref() {}
};
const { acquireSingleCloudGuard } = require('../single-cloud-guard');

const timeout = () => new Error('Query read timeout');
const acquire = () => acquireSingleCloudGuard({ connectionString: 'postgres://fixture', connectionTimeoutMillis: 1000 },
  { retryMs: 5000, onLost: () => assert.fail('el lock no se llegó a tomar') });

for (const [name, planned, expected] of [
  ['ocupado y después agota el plazo: otro Cloud tiene la autoridad', () => [false, timeout()], /ALREADY_HELD/],
  ['agota el plazo sin haber visto el lock: no se pudo comprobar', () => [timeout()], /LOCK_UNAVAILABLE/],
  ['ocupado y después otro error: no se pudo comprobar', () => [false, new Error('fixture: PostgreSQL error')], /LOCK_UNAVAILABLE/],
]) {
  test(name, async t => {
    t.mock.method(console, 'info', () => {});
    answers = planned();
    clients = [];
    await assert.rejects(acquire(), expected);
    assert.deepEqual(answers, []);
    assert.equal(clients.length, 1);
    assert.equal(clients[0].ended, true, 'el cliente se cierra siempre');
  });
}

test('un intento posterior que obtiene el lock lo conserva', async t => {
  t.mock.method(console, 'info', () => {});
  answers = [false, true];
  clients = [];
  assert.doesNotThrow((await acquire()).assertHeld);
  assert.equal(clients[0].ended, false);
});

test('cada adquisición publica una época nueva de 128 bits en application_name antes de pedir el lock', async t => {
  t.mock.method(console, 'info', () => {});
  const epochs = [];
  for (let i = 0; i < 2; i += 1) {
    answers = [true];
    clients = [];
    const guard = await acquire();
    assert.match(guard.epoch, /^[0-9a-f]{32}$/);
    assert.equal(clients[0].options.application_name, `beatgaler-single-cloud-guard:${guard.epoch}`);
    assert.equal(Buffer.byteLength(clients[0].options.application_name), 61);
    assert.equal(guard.held(), true);
    epochs.push(guard.epoch);
  }
  assert.notEqual(epochs[0], epochs[1], 'una época nueva en cada adquisición');
});

test('perder la conexión del lock marca la época como no vigente y avisa una vez', async t => {
  t.mock.method(console, 'info', () => {});
  answers = [true];
  clients = [];
  let lost = 0;
  const guard = await acquireSingleCloudGuard({ connectionString: 'postgres://fixture', connectionTimeoutMillis: 1000 },
    { retryMs: 5000, onLost: () => { lost += 1; } });
  clients[0].emit('error', new Error('fixture: backend terminated'));
  clients[0].emit('end');
  assert.equal(lost, 1);
  assert.equal(guard.held(), false);
  assert.throws(() => guard.assertHeld(), /CLOUD_AUTHORITY_LOCK_LOST/);
});
