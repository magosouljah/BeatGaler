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
  constructor() { super(); this.ended = false; clients.push(this); }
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
