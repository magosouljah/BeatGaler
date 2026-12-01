'use strict';

// E2b: el canje del ticket SSE frente a una revocación simultánea, sin las listas locales (que se retiran en E5).
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { sha256String } = require('../auth-helpers');
const { createEventStreams } = require('../cloud-event-streams');
const { createSessionAuthority } = require('../session-authority');
const { createMemorySessionPort } = require('./helpers/session-fixtures.cjs');

function response() {
  const res = new EventEmitter();
  return Object.assign(res, {
    statusCode: 200, body: null, chunks: [], destroyed: false,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; res.emit('close'); return res; },
    setHeader() {}, flushHeaders() {},
    write(chunk) { res.chunks.push(chunk); },
    end() { res.ended = true; res.emit('close'); },
  });
}

async function fixture() {
  const port = createMemorySessionPort();
  const sessions = createSessionAuthority(port);
  const token = await sessions.issue({ userId: 'usr_1' });
  const sessionHash = sha256String(token);
  const streams = createEventStreams({
    sessions, safeRequestId: value => value, authenticatedInstallation: () => ({ beatgalerUserId: 'install_1' }),
  });
  const issued = response();
  streams.issueTicket({ beatgalerSessionSecurity: { ok: true, innerHash: sessionHash, userId: 'usr_1' } }, issued);
  const open = async (res, beatgalerUserId = 'install_1') => {
    await streams.open({ query: { ticket: issued.body.ticket, beatgalerUserId } }, res);
    return res;
  };
  return { port, sessions, sessionHash, open };
}

test('una revocación durante el canje rechaza el ticket aunque PG respondiera antes con la sesión vigente', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const originalResolve = port.resolve;
  let first = true;
  port.resolve = async hash => {
    const row = await originalResolve(hash);
    if (first) {
      first = false;
      await sessions.revoke({ userId: 'usr_1', sessionHash });
      await new Promise(resolve => setImmediate(resolve));
    }
    return row;
  };
  // `createSessionAuthority` llama al método actual del puerto, así que la sustitución surte efecto.
  const res = await open(response());
  assert.deepEqual([res.statusCode, res.body?.code, res.chunks], [401, 'SESSION_INVALID', []]);
});

test('una respuesta anterior a la revocación no abre el stream aunque la comprobación posterior siga pendiente', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const originalResolve = port.resolve;
  const answer = Promise.withResolvers();
  const read = Promise.withResolvers();
  let calls = 0;
  port.resolve = async hash => {
    calls += 1;
    if (calls === 1) {
      const row = await originalResolve(hash);
      read.resolve();
      await answer.promise;
      return row;
    }
    if (calls === 2) return new Promise(() => {}); // La comprobación del aviso de revocación no responde.
    return originalResolve(hash);
  };
  const res = response();
  const opening = open(res);
  await read.promise;
  await sessions.revoke({ userId: 'usr_1', sessionHash });
  answer.resolve();
  await opening;
  assert.deepEqual([res.statusCode, res.body?.code, res.chunks], [401, 'SESSION_INVALID', []]);
  assert.equal(calls, 3);
});

test('el stream se abre con la sesión vigente, se cierra al revocarla y deja de observar al desconectarse', async () => {
  const { port, sessions, sessionHash, open } = await fixture();
  const res = await open(response());
  assert.equal(res.chunks.length, 1);
  await sessions.revoke({ userId: 'usr_other', sessionHash });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, undefined);
  await sessions.revoke({ userId: 'usr_1', sessionHash });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(res.ended, true);
  const before = port.count('resolve');
  sessions.notifyRevoked('usr_1');
  assert.equal(port.count('resolve'), before);
});

test('el ticket es de un solo uso y solo vale para su instalación; si el cliente se va durante el canje, no se abre', async () => {
  const other = await fixture();
  assert.equal((await other.open(response(), 'install_2')).statusCode, 401);
  assert.equal((await other.open(response())).statusCode, 401);
  assert.equal(other.port.count('resolve'), 0);

  const gone = await fixture();
  const res = response();
  gone.port.before.resolve = async () => { res.destroyed = true; res.emit('close'); };
  await gone.open(res);
  assert.deepEqual([res.chunks, res.body], [[], null]);
  const before = gone.port.count('resolve');
  gone.sessions.notifyRevoked('usr_1');
  assert.equal(gone.port.count('resolve'), before, 'no quedan observadores');
});
